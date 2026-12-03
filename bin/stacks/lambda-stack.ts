import * as cdk from 'aws-cdk-lib'
import { Duration } from 'aws-cdk-lib'
import * as asg from 'aws-cdk-lib/aws-applicationautoscaling'
import { Alarm, ComparisonOperator, MathExpression, Metric, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch'
import * as aws_dynamo from 'aws-cdk-lib/aws-dynamodb'
import { CfnEIP, NatProvider, Vpc } from 'aws-cdk-lib/aws-ec2'
import * as aws_iam from 'aws-cdk-lib/aws-iam'
import * as aws_kms from 'aws-cdk-lib/aws-kms'
import * as aws_lambda from 'aws-cdk-lib/aws-lambda'
import { DynamoEventSource, SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources'
import * as aws_lambda_nodejs from 'aws-cdk-lib/aws-lambda-nodejs'
import { Queue } from 'aws-cdk-lib/aws-sqs'
import { Construct } from 'constructs'
import * as path from 'path'
import { CHAIN_OWNERS_UNREADABLE_METRIC } from '../../lib/chain-owners/owners'
import { POSTED_ORDERS_STREAM_ENV } from '../../lib/util/analytics-events'
import { ChainId, SUPPORTED_CHAINS } from '../../lib/util/chain'
import { STAGE } from '../../lib/util/stage'
import { SERVICE_NAME } from '../constants'
import { AlarmNotifier } from './alerting'
import { postedOrdersDirectStreamName } from './analytics-stack'
import { ChainOwnersFileConstruct } from './chain-owners'
import { DynamoStack, TableCapacityConfig } from './dynamo-stack'
import { logRetentionDays } from './log-retention'
import { ReaperStack } from './reaper-stack'
import { StepFunctionStack } from './step-function-stack'

export interface LambdaStackProps extends cdk.NestedStackProps {
  provisionedConcurrency: number
  // Hard cap on concurrent Get Orders executions, carved out of the account's shared pool
  // (so it is also unavailable to every other function). Two jobs: it stops a Get Orders
  // poll storm from exhausting account concurrency and taking post-order and status tracking
  // down with it, and -- because the query cache lives in each execution environment, so hot
  // partition reads scale with environment count (~ environments / GET_ORDERS_CACHE_TTL_MS)
  // -- it puts a ceiling on those reads. Requests past the cap are rejected by Lambda rather
  // than throttled by DynamoDB. Must be >= the alias' provisioned concurrency.
  getOrdersReservedConcurrency?: number
  stage: STAGE
  envVars: { [key: string]: string }
  kmsKey: aws_kms.Key
  tableCapacityConfig: TableCapacityConfig
  chatbotSNSArn?: string
  incidentIoSNSArn?: string
}
export class LambdaStack extends cdk.NestedStack {
  public readonly postOrderLambda: aws_lambda_nodejs.NodejsFunction
  public readonly postLimitOrderLambda: aws_lambda_nodejs.NodejsFunction
  public readonly getOrdersLambda: aws_lambda_nodejs.NodejsFunction
  public readonly getLimitOrdersLambda: aws_lambda_nodejs.NodejsFunction
  public readonly getNonceLambda: aws_lambda_nodejs.NodejsFunction
  private readonly orderNotificationLambda: aws_lambda_nodejs.NodejsFunction
  private readonly getDocsLambda: aws_lambda_nodejs.NodejsFunction
  private readonly getDocsUILambda: aws_lambda_nodejs.NodejsFunction
  public readonly postOrderLambdaAlias: aws_lambda.Alias
  public readonly postLimitOrderLambdaAlias: aws_lambda.Alias
  public readonly getOrdersLambdaAlias: aws_lambda.Alias
  public readonly getLimitOrdersLambdaAlias: aws_lambda.Alias
  public readonly getNonceLambdaAlias: aws_lambda.Alias
  public readonly getDocsLambdaAlias: aws_lambda.Alias
  public readonly getDocsUILambdaAlias: aws_lambda.Alias
  private readonly orderNotificationLambdaAlias: aws_lambda.Alias

  public readonly chainIdToStatusTrackingStateMachineArn: { [key: string]: string }
  public readonly checkStatusFunction: aws_lambda_nodejs.NodejsFunction
  public readonly ordersTable: aws_dynamo.ITable
  public readonly limitOrdersTable: aws_dynamo.ITable
  public readonly noncesTable: aws_dynamo.ITable

  constructor(scope: Construct, name: string, props: LambdaStackProps) {
    super(scope, name, props)
    const {
      provisionedConcurrency,
      getOrdersReservedConcurrency,
      kmsKey,
      tableCapacityConfig,
      chatbotSNSArn,
      incidentIoSNSArn,
    } = props

    const lambdaName = `${SERVICE_NAME}Lambda`
    const orderNotificationProvisionedConcurrency = 50

    const lambdaRole = new aws_iam.Role(this, `${lambdaName}-LambdaRole`, {
      assumedBy: new aws_iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        aws_iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        aws_iam.ManagedPolicy.fromAwsManagedPolicyName('AWSStepFunctionsFullAccess'),
        aws_iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonDynamoDBFullAccess'),
        aws_iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonS3ReadOnlyAccess'),
      ],
    })

    lambdaRole.addToPolicy(
      new aws_iam.PolicyStatement({
        actions: ['ec2:CreateNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DeleteNetworkInterface'],
        resources: ['*'],
      })
    )

    // allow lambdas to access the cosigner key
    lambdaRole.addToPolicy(
      new cdk.aws_iam.PolicyStatement({
        resources: [kmsKey.keyArn],
        actions: ['kms:GetPublicKey', 'kms:Sign'],
        effect: cdk.aws_iam.Effect.ALLOW,
      })
    )

    const notificationElasticIp = new CfnEIP(this, `NotificationLambdaElasticIp`, {
      domain: 'vpc',
      tags: [
        {
          key: 'Name',
          value: 'NotificationLambdaElasticIp',
        },
      ],
    })

    const vpc = new Vpc(this, 'NotificationLambdaVpc', {
      vpcName: 'NotificationLambdaVpc',
      natGateways: 1,
      natGatewayProvider: NatProvider.gateway({
        eipAllocationIds: [notificationElasticIp.attrAllocationId],
      }),
      maxAzs: 3,
    })

    const databaseStack = new DynamoStack(this, `${SERVICE_NAME}DynamoStack`, {
      tableCapacityConfig,
      chatbotSNSArn,
      incidentIoSNSArn,
    })
    this.ordersTable = databaseStack.ordersTable
    this.limitOrdersTable = databaseStack.limitOrdersTable
    this.noncesTable = databaseStack.nonceTable

    // Read before every status write and every tracking start (lib/chain-owners/owners.ts).
    const chainOwners = new ChainOwnersFileConstruct(this, 'ChainOwners', { chainIds: SUPPORTED_CHAINS })
    chainOwners.grantRead(lambdaRole)
    const chainOwnersEnv = { CHAIN_OWNERS_BUCKET: chainOwners.bucket.bucketName }

    new ReaperStack(this, `${SERVICE_NAME}ReaperStack`, {
      environmentVariables: {
        ...props.envVars,
      },
    })

    const sfnStack = new StepFunctionStack(this, `${SERVICE_NAME}SfnStack`, {
      stage: props.stage as STAGE,
      envVars: {
        ...props.envVars,
        ...chainOwnersEnv,
      },
      lambdaRole: lambdaRole,
    })
    this.chainIdToStatusTrackingStateMachineArn = sfnStack.chainIdToStatusTrackingStateMachineArn
    this.checkStatusFunction = sfnStack.checkStatusFunction

    const getOrdersEnv = {
      ...props.envVars,
      stage: props.stage as STAGE,
      KMS_KEY_ID: kmsKey.keyId,
      VERSION: '10',
      NODE_OPTIONS: '--enable-source-maps',
    }

    this.getOrdersLambda = new aws_lambda_nodejs.NodejsFunction(this, `GetOrders${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/get-orders/index.ts'),
      handler: 'getOrdersHandler',
      reservedConcurrentExecutions: getOrdersReservedConcurrency,
      timeout: Duration.seconds(29),
      memorySize: 1024,
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: getOrdersEnv,
      tracing: aws_lambda.Tracing.ACTIVE,
      logRetention: logRetentionDays(props.stage),
    })

    this.orderNotificationLambda = new aws_lambda_nodejs.NodejsFunction(this, `OrderNotification${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/order-notification/index.ts'),
      handler: 'orderNotificationHandler',
      retryAttempts: 0,
      memorySize: 1024,
      timeout: Duration.seconds(29),
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: {
        ...props.envVars,
        stage: props.stage as STAGE,
        KMS_KEY_ID: kmsKey.keyId,
        VERSION: '9',
        NODE_OPTIONS: '--enable-source-maps',
      },
      vpc,
      vpcSubnets: {
        subnets: [...vpc.privateSubnets],
      },
      logRetention: logRetentionDays(props.stage),
    })

    const notificationConfig = {
      startingPosition: aws_lambda.StartingPosition.TRIM_HORIZON,
      batchSize: 1,
      retryAttempts: 0,
      bisectBatchOnError: true,
      reportBatchItemFailures: true,
      parallelizationFactor: 10,
    }

    const orderNotificationDlq = new Queue(this, 'orderNotificationDlq')
    const limitOrderNotificationDlq = new Queue(this, 'limitOrderNotificationDlq')

    this.orderNotificationLambda.addEventSource(
      new DynamoEventSource(databaseStack.ordersTable, {
        ...notificationConfig,
        onFailure: new SqsDlq(orderNotificationDlq),
      })
    )

    this.orderNotificationLambda.addEventSource(
      new DynamoEventSource(databaseStack.limitOrdersTable, {
        ...notificationConfig,
        onFailure: new SqsDlq(limitOrderNotificationDlq),
      })
    )

    const postOrderEnv: any = {
      ...props.envVars,
      stage: props.stage as STAGE,
      KMS_KEY_ID: kmsKey.keyId,
      VERSION: '10',
      NODE_OPTIONS: '--enable-source-maps',
      REGION: this.region,
      ...chainOwnersEnv,
    }

    // Lambda caps all env vars at 4KB total, and a full ARN per chain does not
    // fit as the chain list grows. Publish just the names in one JSON map;
    // lib/util/stateMachineArn.ts rebuilds the ARN from a name plus REGION and
    // ACCOUNT_ID (keep the two in sync).
    postOrderEnv.ACCOUNT_ID = this.account
    postOrderEnv.STATE_MACHINE_NAMES = `{${SUPPORTED_CHAINS.map(
      (chainId) => `"${chainId}":"${sfnStack.chainIdToStatusTrackingStateMachineName[chainId]}"`
    ).join(',')}}`

    // The post Lambdas put each posted order's analytics record on this stream (analytics-stack.ts).
    // Named, not referenced, to keep the analytics stack's dependency on these Lambdas one-way.
    const postedOrdersStreamName = postedOrdersDirectStreamName(props.stage)
    postOrderEnv[POSTED_ORDERS_STREAM_ENV] = postedOrdersStreamName
    lambdaRole.addToPolicy(
      new aws_iam.PolicyStatement({
        actions: ['firehose:PutRecord'],
        resources: [
          cdk.Stack.of(this).formatArn({
            service: 'firehose',
            resource: 'deliverystream',
            resourceName: postedOrdersStreamName,
          }),
        ],
      })
    )

    const postOrderMemorySize = props.stage === STAGE.PROD ? 2048 : 1024

    this.postOrderLambda = new aws_lambda_nodejs.NodejsFunction(this, `PostOrder${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/post-order/index.ts'),
      handler: 'postOrderHandler',
      timeout: Duration.seconds(29),
      memorySize: postOrderMemorySize,
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: postOrderEnv,
      tracing: aws_lambda.Tracing.ACTIVE,
      logRetention: logRetentionDays(props.stage),
    })

    this.postLimitOrderLambda = new aws_lambda_nodejs.NodejsFunction(this, `PostLimitOrder${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/post-limit-order/index.ts'),
      handler: 'postLimitOrderHandler',
      timeout: Duration.seconds(29),
      memorySize: postOrderMemorySize,
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: postOrderEnv,
      tracing: aws_lambda.Tracing.ACTIVE,
      logRetention: logRetentionDays(props.stage),
    })

    this.getLimitOrdersLambda = new aws_lambda_nodejs.NodejsFunction(this, `GetLimitOrders${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/get-limit-orders/index.ts'),
      handler: 'getLimitOrdersHandler',
      timeout: Duration.seconds(5),
      memorySize: 512,
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: getOrdersEnv,
      logRetention: logRetentionDays(props.stage),
    })

    this.getNonceLambda = new aws_lambda_nodejs.NodejsFunction(this, `GetNonce${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/get-nonce/index.ts'),
      handler: 'getNonceHandler',
      memorySize: 512,
      timeout: Duration.seconds(29),
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: {
        ...props.envVars,
        stage: props.stage as STAGE,
        KMS_KEY_ID: kmsKey.keyId,
        VERSION: '9',
        NODE_OPTIONS: '--enable-source-maps',
      },
      tracing: aws_lambda.Tracing.ACTIVE,
      logRetention: logRetentionDays(props.stage),
    })

    this.getDocsLambda = new aws_lambda_nodejs.NodejsFunction(this, `GetDocs${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/get-docs/index.ts'),
      handler: 'getDocsHandler',
      memorySize: 512,
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: {
        stage: props.stage as STAGE,
        ...props.envVars,
        KMS_KEY_ID: kmsKey.keyId,
        VERSION: '9',
        NODE_OPTIONS: '--enable-source-maps',
      },
      logRetention: logRetentionDays(props.stage),
    })

    this.getDocsUILambda = new aws_lambda_nodejs.NodejsFunction(this, `GetDocsUI${lambdaName}`, {
      role: lambdaRole,
      runtime: aws_lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '../../lib/handlers/get-docs/index.ts'),
      handler: 'getDocsUIHandler',
      memorySize: 512,
      bundling: {
        minify: true,
        sourceMap: true,
      },
      environment: {
        stage: props.stage as STAGE,
        KMS_KEY_ID: kmsKey.keyId,
        ...props.envVars,
        VERSION: '9',
        NODE_OPTIONS: '--enable-source-maps',
      },
      logRetention: logRetentionDays(props.stage),
    })

    const enableProvisionedConcurrency = provisionedConcurrency > 0

    this.getOrdersLambdaAlias = new aws_lambda.Alias(this, `GetOrdersLiveAlias`, {
      aliasName: 'live',
      version: this.getOrdersLambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.postOrderLambdaAlias = new aws_lambda.Alias(this, `PostOrderLiveAlias`, {
      aliasName: 'live',
      version: this.postOrderLambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.postLimitOrderLambdaAlias = new aws_lambda.Alias(this, `PostLimitOrderLiveAlias`, {
      aliasName: 'live',
      version: this.postLimitOrderLambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.getLimitOrdersLambdaAlias = new aws_lambda.Alias(this, `GetLimitOrdersLiveAlias`, {
      aliasName: 'live',
      version: this.getLimitOrdersLambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.getNonceLambdaAlias = new aws_lambda.Alias(this, `GetNonceLiveAlias`, {
      aliasName: 'live',
      version: this.getNonceLambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.getDocsLambdaAlias = new aws_lambda.Alias(this, `GetDocsLiveAlias`, {
      aliasName: 'live',
      version: this.getDocsLambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.getDocsUILambdaAlias = new aws_lambda.Alias(this, `GetDocsUILiveAlias`, {
      aliasName: 'live',
      version: this.getDocsUILambda.currentVersion,
      provisionedConcurrentExecutions: enableProvisionedConcurrency ? provisionedConcurrency : undefined,
    })

    this.orderNotificationLambdaAlias = new aws_lambda.Alias(this, `OrderNotificationAlias`, {
      aliasName: 'live',
      version: this.orderNotificationLambda.currentVersion,
      provisionedConcurrentExecutions: orderNotificationProvisionedConcurrency,
    })

    if (enableProvisionedConcurrency) {
      const postOrderTarget = new asg.ScalableTarget(this, `${lambdaName}-PostOrder-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 2,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.postOrderLambdaAlias.lambda.functionName}:${this.postOrderLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      postOrderTarget.node.addDependency(this.postOrderLambdaAlias)
      postOrderTarget.scaleToTrackMetric(`${lambdaName}-PostOrder-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const PostLimitOrderTarget = new asg.ScalableTarget(this, `${lambdaName}-PostLimitOrder-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 2,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.postLimitOrderLambdaAlias.lambda.functionName}:${this.postLimitOrderLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      PostLimitOrderTarget.node.addDependency(this.postLimitOrderLambdaAlias)
      PostLimitOrderTarget.scaleToTrackMetric(`${lambdaName}-PostLimitOrder-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const getOrdersTarget = new asg.ScalableTarget(this, `GetOrders-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 2,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.getOrdersLambdaAlias.lambda.functionName}:${this.getOrdersLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      getOrdersTarget.node.addDependency(this.getOrdersLambdaAlias)

      getOrdersTarget.scaleToTrackMetric(`GetOrders-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const getLimitOrdersTarget = new asg.ScalableTarget(this, `GetLimitOrders-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 100,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.getLimitOrdersLambdaAlias.lambda.functionName}:${this.getLimitOrdersLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      getLimitOrdersTarget.node.addDependency(this.getLimitOrdersLambda)

      getLimitOrdersTarget.scaleToTrackMetric(`GetLimitOrders-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const getNonceTarget = new asg.ScalableTarget(this, `GetNonce-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 2,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.getNonceLambdaAlias.lambda.functionName}:${this.getNonceLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      getNonceTarget.node.addDependency(this.getNonceLambdaAlias)

      getNonceTarget.scaleToTrackMetric(`GetNonce-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const getDocsTarget = new asg.ScalableTarget(this, `GetDocs-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 2,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.getDocsLambdaAlias.lambda.functionName}:${this.getDocsLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      getDocsTarget.node.addDependency(this.getDocsLambdaAlias)

      getDocsTarget.scaleToTrackMetric(`GetDocs-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const getDocsUITarget = new asg.ScalableTarget(this, `GetDocsUI-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 2,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.getDocsUILambdaAlias.lambda.functionName}:${this.getDocsUILambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      getDocsUITarget.node.addDependency(this.getDocsUILambdaAlias)

      getDocsUITarget.scaleToTrackMetric(`GetDocsUI-ProvConcTracking`, {
        targetValue: 0.8,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })

      const orderNotificationLambdaTarget = new asg.ScalableTarget(this, `OrderNotificationLambda-ProvConcASG`, {
        serviceNamespace: asg.ServiceNamespace.LAMBDA,
        maxCapacity: provisionedConcurrency * 4,
        minCapacity: provisionedConcurrency,
        resourceId: `function:${this.orderNotificationLambdaAlias.lambda.functionName}:${this.orderNotificationLambdaAlias.aliasName}`,
        scalableDimension: 'lambda:function:ProvisionedConcurrency',
      })

      orderNotificationLambdaTarget.node.addDependency(this.orderNotificationLambdaAlias)

      orderNotificationLambdaTarget.scaleToTrackMetric(`OrderNotificationLambda-ProvConcTracking`, {
        targetValue: 0.5,
        predefinedMetric: asg.PredefinedMetric.LAMBDA_PROVISIONED_CONCURRENCY_UTILIZATION,
      })
    }

    const notifier = new AlarmNotifier(this, { chatbotSNSArn, incidentIoSNSArn })

    // Reserved concurrency turns a Get Orders poll storm into Lambda throttles instead of a
    // DynamoDB throttle spiral. Sustained throttling is the earliest signal that the endpoint is
    // over its ceiling: on Sep 2 it led the API 5xx rate by five minutes. A ratio, not a count:
    // the cap sheds bursts of ~10k throttles (under 1% of requests) most days, which is the cap
    // doing its job; on Sep 2 the ratio went 21% -> 86% in two periods.
    const getOrdersThrottlesAlarm = new Alarm(this, `${SERVICE_NAME}-SEV2-GetOrders-LambdaThrottles`, {
      alarmName: `${SERVICE_NAME}-SEV2-GetOrders-LambdaThrottles`,
      metric: new MathExpression({
        expression: '100 * FILL(throttles, 0) / (FILL(invocations, 0) + FILL(throttles, 0))',
        period: Duration.minutes(5),
        usingMetrics: {
          throttles: this.getOrdersLambda.metricThrottles({ period: Duration.minutes(5), statistic: 'sum' }),
          invocations: this.getOrdersLambda.metricInvocations({ period: Duration.minutes(5), statistic: 'sum' }),
        },
      }),
      threshold: 10,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: TreatMissingData.NOT_BREACHING,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
    })
    notifier.page(getOrdersThrottlesAlarm)

    const postOrder4xxRateMetric = new MathExpression({
      expression: '(por4xx/por) * 100',
      period: Duration.minutes(5),
      usingMetrics: {
        por: new Metric({
          namespace: 'Uniswap',
          metricName: 'PostOrderRequest',
          dimensionsMap: { Service: 'UniswapXService' },
          unit: cdk.aws_cloudwatch.Unit.COUNT,
          statistic: 'sum',
        }),
        por4xx: new Metric({
          namespace: 'Uniswap',
          metricName: 'PostOrderStatus4XX',
          dimensionsMap: { Service: 'UniswapXService' },
          unit: cdk.aws_cloudwatch.Unit.COUNT,
          statistic: 'sum',
        }),
      },
    })

    const sev2PostOrder4xxRate = new Alarm(this, `${SERVICE_NAME}-SEV2-4XX-PostOrder`, {
      alarmName: `${SERVICE_NAME}-SEV2-4XX-PostOrder`,
      metric: postOrder4xxRateMetric,
      threshold: 60,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: TreatMissingData.IGNORE,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    })

    const sev3PostOrder4xxRate = new Alarm(this, `${SERVICE_NAME}-SEV3-4XX-PostOrder`, {
      alarmName: `${SERVICE_NAME}-SEV3-4XX-PostOrder`,
      metric: postOrder4xxRateMetric,
      threshold: 30,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
    })

    // Slack only despite SEV2: the 4xx rate is client-driven and crossed 60% for two periods
    // ~150 times in the two months to Oct 26, so it is not a paging signal.
    notifier.notify(sev2PostOrder4xxRate, sev3PostOrder4xxRate)

    // Post-persist failures: the order was accepted and stored, but the follow-on work threw.
    // OrderPoster swallows that on purpose so an accepted order is never reported as
    // rejected, so the request still returns 201 and no 4xx/5xx alarm moves. A tracker that
    // already exists for the order (a duplicate post) is counted separately, as
    // PostOrderTrackerAlreadyExists, and does not count here.
    const sev3PostOrderPostPersistFailure = new Alarm(this, `${SERVICE_NAME}-SEV3-PostOrderPostPersistFailure`, {
      alarmName: `${SERVICE_NAME}-SEV3-PostOrderPostPersistFailure`,
      alarmDescription:
        'Orders are being accepted but their post-persist processing is failing, most likely because status-tracking step functions are not starting. Requests still succeed, so no error-rate alarm fires for this.',
      metric: new Metric({
        namespace: 'Uniswap',
        metricName: 'PostOrderPostPersistFailure',
        dimensionsMap: { Service: 'UniswapXService' },
        unit: cdk.aws_cloudwatch.Unit.COUNT,
        statistic: 'sum',
        period: Duration.minutes(5),
      }),
      threshold: 5,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      // No datapoints means no failures. Tracking stopping entirely is the heartbeat's job.
      treatMissingData: TreatMissingData.IGNORE,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    })
    notifier.notify(sev3PostOrderPostPersistFailure)

    // Posted-order analytics puts that failed. The record is dropped, the post still succeeds and
    // nothing else moves, so a broken stream or grant would otherwise be a silent gap in Data Eng's
    // posted_orders. A lone timeout is normal; a few in each of two periods in a row is not.
    const sev3PostedOrderAnalyticsDropped = new Alarm(this, `${SERVICE_NAME}-SEV3-PostedOrderAnalyticsDropped`, {
      alarmName: `${SERVICE_NAME}-SEV3-PostedOrderAnalyticsDropped`,
      alarmDescription:
        "Posted-order analytics records are failing to reach the PostedOrdersDirect Firehose stream and are being dropped. Posts still succeed. Check the stream and the post Lambdas' firehose:PutRecord grant.",
      metric: new Metric({
        namespace: 'Uniswap',
        metricName: 'PostedOrderAnalyticsDropped',
        dimensionsMap: { Service: 'UniswapXService' },
        unit: cdk.aws_cloudwatch.Unit.COUNT,
        statistic: 'sum',
        period: Duration.minutes(5),
      }),
      threshold: 3,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      // No datapoints means nothing was dropped.
      treatMissingData: TreatMissingData.NOT_BREACHING,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    })
    notifier.notify(sev3PostedOrderAnalyticsDropped)

    // The chain owner file can't be read or doesn't parse. Readers keep their last good read, but
    // a fresh process has none and treats every chain as legacy, so once a chain has moved, legacy
    // can write on it again. Two periods in a row, so one S3 blip doesn't alarm; a bad edit
    // persists and does. Emitted by the tracker, both post Lambdas and the reaper, through
    // powertools (dimension `service`).
    const sev3ChainOwnersUnreadable = new Alarm(this, `${SERVICE_NAME}-SEV3-ChainOwnersUnreadable`, {
      alarmName: `${SERVICE_NAME}-SEV3-ChainOwnersUnreadable`,
      alarmDescription:
        'The chain owner file (s3://uniswapx-chain-owners-<account>/chain-owners.json) is unreadable or invalid. New processes treat every chain as legacy until it is fixed.',
      metric: new Metric({
        namespace: 'Uniswap',
        metricName: CHAIN_OWNERS_UNREADABLE_METRIC,
        dimensionsMap: { service: SERVICE_NAME },
        unit: cdk.aws_cloudwatch.Unit.COUNT,
        statistic: 'sum',
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: TreatMissingData.NOT_BREACHING,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    })
    notifier.notify(sev3ChainOwnersUnreadable)

    // A record lands in a notification DLQ when the handler throws on it before or while sending:
    // the stream row doesn't parse into an order (an order type or reactor the SDK doesn't know, for
    // one), or the webhook list can't be read. The event sources don't retry, so that order
    // change's webhooks were never sent and nothing else says so. Both queues took no messages in
    // the two weeks to Nov 17, so one message is worth a look.
    //
    // Messages sent, not queue depth: a message sits in the queue for four days, so a depth alarm
    // would stay in ALARM that long after one failure and say nothing about the next.
    const notificationDlqs: [string, Queue, string][] = [
      ['OrderNotificationDlq', orderNotificationDlq, 'Orders'],
      ['LimitOrderNotificationDlq', limitOrderNotificationDlq, 'LimitOrders'],
    ]
    for (const [name, queue, table] of notificationDlqs) {
      const sev3NotificationDlq = new Alarm(this, `${SERVICE_NAME}-SEV3-${name}`, {
        alarmName: `${SERVICE_NAME}-SEV3-${name}`,
        alarmDescription: `The order notification Lambda failed on a ${table} stream record, so that order change's webhooks were not sent. The record's stream position is in the ${name} queue; the error is in the Lambda's logs as "Unexpected failure in handler."`,
        metric: queue.metricNumberOfMessagesSent({ statistic: 'sum', period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        // SQS stops publishing a queue's metrics once it has been idle for six hours.
        treatMissingData: TreatMissingData.NOT_BREACHING,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      })
      notifier.notify(sev3NotificationDlq)
    }

    // Heartbeat: mainnet's order-status-tracking state machine has started no run for an hour. The
    // step function alarms are failure-rate alarms with missing data ignored, so they stay OK when
    // nothing starts at all, which is what a broken state machine ARN or a bad deploy looks like.
    //
    // It counts AWS/States ExecutionsStarted on chain 1's state machine: every run, whoever starts
    // it. That includes this service's post path, uniswapx's once mainnet's posting moves there (it
    // keeps starting this state machine while legacy still tracks mainnet), and the tracker's own
    // restarts (check-order-status starts a fresh run of an open order after ~300 polls, so
    // long-lived limit orders restart for months). So it proves the state machine is alive and
    // reachable, not that new orders get trackers: restarts alone keep it OK. The counter it
    // replaces, OrderTrackerStarted, counted new orders' tracker starts only, but only this
    // service's post path emits it, so it would have paged an hour after mainnet's posting moved.
    // After that move, new mainnet orders' tracker starts are watched on uniswapx's side.
    //
    // One chain because ExecutionsStarted is per state machine and summing one per chain exceeds
    // CloudWatch's 10-metric limit for math-expression alarms; mainnet is the busiest chain still
    // tracked here. Retire it when mainnet's tracking moves too.
    //
    // Prod only: beta has no steady order flow. In prod the quietest hour on chain 1 of the 14 days
    // to Dec 2 still had 1,794 runs started, restarts included; new orders on every chain were a
    // median 142 an hour.
    if (props.stage === STAGE.PROD) {
      const sev2NoOrderTrackersStarted = new Alarm(this, `${SERVICE_NAME}-SEV2-NoOrderTrackersStarted`, {
        alarmName: `${SERVICE_NAME}-SEV2-NoOrderTrackersStarted`,
        alarmDescription:
          'No order-status-tracking step function has started on mainnet for an hour. Order statuses only resolve through the slower reaper, and step-function fill analytics are not emitted.',
        metric: new Metric({
          namespace: 'AWS/States',
          metricName: 'ExecutionsStarted',
          dimensionsMap: { StateMachineArn: sfnStack.chainIdToStatusTrackingStateMachineArn[ChainId.MAINNET] },
          statistic: 'sum',
          period: Duration.hours(1),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        // Missing data is the failure being detected.
        treatMissingData: TreatMissingData.BREACHING,
        comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      })
      notifier.page(sev2NoOrderTrackersStarted)
    }

    // 5xx error-rate alarms per endpoint. Each endpoint emits a `<Endpoint>Request` counter
    // and a `<Endpoint>Status5XX` counter via embedded metrics, recorded by the base API handler.
    // Two-tier alarm so we get both a slow-burn and a fast catastrophic signal:
    //   - sustained:    > 10% for 20 min (4 of 4 5-min datapoints) — would have caught the
    //                   noNetwork-from-bad-RPC incident that blocked PostOrder for ~24h silently
    //   - catastrophic: > 90% for 10 min (2 of 2 5-min datapoints) — fires faster on hard outages
    //
    // Coverage note for adjacent handlers:
    //   - `post-limit-order` reuses the `PostOrderHandler` class, so its responses already
    //     increment `PostOrderRequest` / `PostOrderStatus5XX` and are covered by the PostOrder
    //     alarm below — adding a separate entry would double-monitor the same metric.
    //   - `check-order-status` is an SfnLambdaHandler invoked by Step Functions, not API Gateway;
    //     it has no HTTP status code and emits no `*Status5XX` metric. Failures there surface
    //     via the Lambda error metric and step function alarms.
    const endpointsForFiveXxAlarms: { name: string; requestMetric: string; errorMetric: string }[] = [
      { name: 'PostOrder', requestMetric: 'PostOrderRequest', errorMetric: 'PostOrderStatus5XX' },
      { name: 'GetOrders', requestMetric: 'GetOrdersRequest', errorMetric: 'GetOrdersStatus5XX' },
      { name: 'GetNonce', requestMetric: 'GetNonceRequest', errorMetric: 'GetNonceStatus5XX' },
    ]

    for (const { name, requestMetric, errorMetric } of endpointsForFiveXxAlarms) {
      const fiveXxRateMetric = new MathExpression({
        expression: '(errors/requests) * 100',
        period: Duration.minutes(5),
        usingMetrics: {
          requests: new Metric({
            namespace: 'Uniswap',
            metricName: requestMetric,
            dimensionsMap: { Service: 'UniswapXService' },
            unit: cdk.aws_cloudwatch.Unit.COUNT,
            statistic: 'sum',
          }),
          errors: new Metric({
            namespace: 'Uniswap',
            metricName: errorMetric,
            dimensionsMap: { Service: 'UniswapXService' },
            unit: cdk.aws_cloudwatch.Unit.COUNT,
            statistic: 'sum',
          }),
        },
      })

      const sustainedAlarm = new Alarm(this, `${SERVICE_NAME}-SEV2-5XX-${name}`, {
        alarmName: `${SERVICE_NAME}-SEV2-5XX-${name}`,
        metric: fiveXxRateMetric,
        threshold: 10,
        evaluationPeriods: 4,
        datapointsToAlarm: 4,
        treatMissingData: TreatMissingData.NOT_BREACHING,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      })

      const catastrophicAlarm = new Alarm(this, `${SERVICE_NAME}-SEV2-5XX-${name}-Catastrophic`, {
        alarmName: `${SERVICE_NAME}-SEV2-5XX-${name}-Catastrophic`,
        metric: fiveXxRateMetric,
        threshold: 90,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: TreatMissingData.NOT_BREACHING,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      })

      notifier.page(sustainedAlarm, catastrophicAlarm)
    }

    for (const chainId of SUPPORTED_CHAINS) {
      const orderNotificationErrorRateMetric = new MathExpression({
        expression: '100*(errors/attempts)',
        period: Duration.minutes(5),
        usingMetrics: {
          errors: new Metric({
            namespace: 'Uniswap',
            metricName: `OrderNotificationSendFailure-chain-${chainId}`,
            dimensionsMap: { Service: 'UniswapXService' },
            unit: cdk.aws_cloudwatch.Unit.COUNT,
            statistic: 'sum',
          }),
          attempts: new Metric({
            namespace: 'Uniswap',
            metricName: `OrderNotificationAttempt-chain-${chainId}`,
            dimensionsMap: { Service: 'UniswapXService' },
            unit: cdk.aws_cloudwatch.Unit.COUNT,
            statistic: 'sum',
          }),
        },
      })

      const sev2OrderNotificationErrorRate = new Alarm(this, `OrderNotificationSev2ErrorRate-chain-${chainId}`, {
        alarmName: `${SERVICE_NAME}-SEV2-${props.stage}-OrderNotificationErrorRate-chain-${chainId}`,
        metric: orderNotificationErrorRateMetric,
        threshold: 30,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        treatMissingData: TreatMissingData.IGNORE,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      })

      const sev3OrderNotificationErrorRate = new Alarm(this, `OrderNotificationSev3ErrorRate-chain-${chainId}`, {
        alarmName: `${SERVICE_NAME}-SEV3-${props.stage}-OrderNotificationErrorRate-chain-${chainId}`,
        metric: orderNotificationErrorRateMetric,
        threshold: 10,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        treatMissingData: TreatMissingData.IGNORE,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      })

      notifier.page(sev2OrderNotificationErrorRate)
      notifier.notify(sev3OrderNotificationErrorRate)
    }
  }
}
