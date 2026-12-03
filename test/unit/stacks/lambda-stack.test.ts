import * as cdk from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { PROD_TABLE_CAPACITY } from '../../../bin/config'
import { LambdaStack } from '../../../bin/stacks/lambda-stack'
import { ChainId, SUPPORTED_CHAINS } from '../../../lib/util/chain'
import { STAGE } from '../../../lib/util/stage'

const INCIDENT_IO_ARN = 'arn:aws:sns:us-east-2:123456789012:incident-io'
const CHATBOT_ARN = 'arn:aws:sns:us-east-2:123456789012:chatbot'

describe('LambdaStack', () => {
  const buildStackAndTemplate = (stage: STAGE): { stack: LambdaStack; template: Template } => {
    // An empty bundling-stacks list skips esbuild, which would otherwise bundle every handler.
    const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } })
    const parent = new cdk.Stack(app, 'TestParent', { env: { account: '123456789012', region: 'us-east-2' } })
    const stack = new LambdaStack(parent, 'TestLambdaStack', {
      provisionedConcurrency: 0,
      stage,
      envVars: {},
      kmsKey: new cdk.aws_kms.Key(parent, 'TestKey'),
      tableCapacityConfig: PROD_TABLE_CAPACITY,
      chatbotSNSArn: CHATBOT_ARN,
      incidentIoSNSArn: INCIDENT_IO_ARN,
    })
    return { stack, template: Template.fromStack(stack) }
  }
  const buildTemplate = (stage: STAGE): Template => buildStackAndTemplate(stage).template

  const postOrderEnv = (t: Template): Record<string, unknown> => {
    const fns = t.findResources('AWS::Lambda::Function')
    const entry = Object.entries(fns).find(([id]) => id.startsWith('PostOrder'))
    if (!entry) throw new Error('no PostOrder function in the template')
    return entry[1].Properties.Environment.Variables
  }

  it('publishes a STATE_MACHINE_NAMES entry per chain with no "undefined" values', () => {
    // An Fn::Join over Fn::GetAtt tokens, so assert on the serialized intrinsic. The Aug 24
    // incident read an unpopulated map: every chain interpolated to the string "undefined" and
    // every StartExecution failed against :stateMachine:undefined.
    const serialized = JSON.stringify(postOrderEnv(buildTemplate(STAGE.BETA)).STATE_MACHINE_NAMES)

    expect(serialized).not.toContain('undefined')
    expect(serialized).toContain('Fn::GetAtt')
    for (const chainId of SUPPORTED_CHAINS) {
      expect(serialized).toContain(`\\"${chainId}\\":\\"`)
    }
  })

  it('does not publish one state machine env var per chain', () => {
    // The per-chain STATE_MACHINE_ARN_<chainId> shape is what exhausted Lambda's 4KB env limit.
    const vars = postOrderEnv(buildTemplate(STAGE.BETA))
    expect(Object.keys(vars).filter((k) => k.startsWith('STATE_MACHINE_ARN_'))).toEqual([])
  })

  it('names the posted-orders direct stream to the post Lambdas and lets them put to it alone', () => {
    const template = buildTemplate(STAGE.PROD)
    expect(postOrderEnv(template).POSTED_ORDERS_ANALYTICS_STREAM).toEqual('GoudaService-prod-PostedOrdersDirect')
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          {
            Action: 'firehose:PutRecord',
            Effect: 'Allow',
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':firehose:us-east-2:123456789012:deliverystream/GoudaService-prod-PostedOrdersDirect',
                ],
              ],
            },
          },
        ]),
      }),
    })
  })

  it('pages in prod when no order trackers start for an hour, treating missing data as breaching', () => {
    buildTemplate(STAGE.PROD).hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'GoudaService-SEV2-NoOrderTrackersStarted',
      Namespace: 'AWS/States',
      MetricName: 'ExecutionsStarted',
      Statistic: 'Sum',
      Period: 3600,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
      AlarmActions: Match.arrayWith([INCIDENT_IO_ARN]),
      OKActions: [INCIDENT_IO_ARN],
    })
  })

  it("counts tracker starts on mainnet's state machine, whoever starts them", () => {
    // Not the OrderTrackerStarted counter: only this service's post path emits it, and mainnet's
    // posting moves to uniswapx while its runs still start on this state machine.
    const { stack, template } = buildStackAndTemplate(STAGE.PROD)
    const alarms = template.findResources('AWS::CloudWatch::Alarm', {
      Properties: { AlarmName: 'GoudaService-SEV2-NoOrderTrackersStarted' },
    })
    const [alarm] = Object.values(alarms)
    expect(alarm.Properties.Dimensions).toHaveLength(1)
    const [dimension] = alarm.Properties.Dimensions
    expect(dimension.Name).toEqual('StateMachineArn')

    const sfnStack = stack.node.findChild('GoudaServiceSfnStack') as cdk.NestedStack
    const mainnetStateMachine = sfnStack.node.findChild(`GoudaService-prod-OrderStatusTracking-${ChainId.MAINNET}`)
    const [nestedStackResource, output] = dimension.Value['Fn::GetAtt']
    expect(nestedStackResource).toEqual(stack.getLogicalId(sfnStack.nestedStackResource as cdk.CfnElement))
    // CDK names a nested stack's output after the referenced construct's unique id.
    expect(output).toEqual(`Outputs.${cdk.Names.uniqueId(mainnetStateMachine)}Arn`)
  })

  it('has no tracker heartbeat outside prod', () => {
    buildTemplate(STAGE.BETA).resourcePropertiesCountIs(
      'AWS::CloudWatch::Alarm',
      { AlarmName: 'GoudaService-SEV2-NoOrderTrackersStarted' },
      0
    )
  })

  it('sends post-persist failures to Slack without paging', () => {
    buildTemplate(STAGE.PROD).hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'GoudaService-SEV3-PostOrderPostPersistFailure',
      MetricName: 'PostOrderPostPersistFailure',
      TreatMissingData: 'ignore',
      AlarmActions: [CHATBOT_ARN],
      OKActions: Match.absent(),
    })
  })

  it('sends dropped posted-order analytics records to Slack without paging', () => {
    buildTemplate(STAGE.PROD).hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'GoudaService-SEV3-PostedOrderAnalyticsDropped',
      Namespace: 'Uniswap',
      MetricName: 'PostedOrderAnalyticsDropped',
      Dimensions: [{ Name: 'Service', Value: 'UniswapXService' }],
      Threshold: 3,
      EvaluationPeriods: 2,
      TreatMissingData: 'notBreaching',
      AlarmActions: [CHATBOT_ARN],
      OKActions: Match.absent(),
    })
  })

  it.each([
    ['GoudaService-SEV3-OrderNotificationDlq', 'orderNotificationDlq'],
    ['GoudaService-SEV3-LimitOrderNotificationDlq', 'limitOrderNotificationDlq'],
  ])('sends %s to Slack on the first record that lands in its queue', (alarmName, queueIdPrefix) => {
    const template = buildTemplate(STAGE.PROD)
    const alarm = Object.values(
      template.findResources('AWS::CloudWatch::Alarm', { Properties: { AlarmName: alarmName } })
    )
    expect(alarm).toHaveLength(1)
    expect(alarm[0].Properties).toMatchObject({
      Namespace: 'AWS/SQS',
      MetricName: 'NumberOfMessagesSent',
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      // An idle queue publishes no metrics; that is the healthy state.
      TreatMissingData: 'notBreaching',
      AlarmActions: [CHATBOT_ARN],
    })
    expect(alarm[0].Properties.OKActions).toBeUndefined()
    // Each alarm watches its own queue, the one its table's stream fails into.
    const queueId = alarm[0].Properties.Dimensions[0].Value['Fn::GetAtt'][0] as string
    expect(alarm[0].Properties.Dimensions[0].Name).toEqual('QueueName')
    expect(queueId.startsWith(queueIdPrefix)).toBe(true)
    const mappings = Object.values(template.findResources('AWS::Lambda::EventSourceMapping'))
    const mapping = mappings.find((m) => JSON.stringify(m.Properties.DestinationConfig).includes(queueId))
    const source = JSON.stringify(mapping?.Properties.EventSourceArn)
    expect(source).toContain('OrdersTable')
    expect(source.includes('LimitOrdersTable')).toBe(queueIdPrefix.startsWith('limit'))
  })

  describe('chain owner file', () => {
    const beta = buildTemplate(STAGE.BETA)
    const bucketRef = () => {
      const buckets = Object.keys(beta.findResources('AWS::S3::Bucket'))
      expect(buckets).toHaveLength(1)
      return { Ref: buckets[0] }
    }

    it('is a versioned, private, retained bucket named from the account', () => {
      beta.hasResource('AWS::S3::Bucket', {
        Properties: Match.objectLike({
          BucketName: 'uniswapx-chain-owners-123456789012',
          VersioningConfiguration: { Status: 'Enabled' },
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true,
          },
        }),
        DeletionPolicy: 'Retain',
      })
    })

    it('is created once with every supported chain on legacy, never overwriting an existing file', () => {
      const seeds = Object.values(beta.findResources('Custom::AWS'))
      expect(seeds).toHaveLength(1)
      expect(seeds[0].Properties.Update).toBeUndefined()
      expect(seeds[0].Properties.Delete).toBeUndefined()
      // Create is the SDK call as JSON, joined around the bucket's Ref.
      const parts = seeds[0].Properties.Create['Fn::Join'][1] as unknown[]
      const call = JSON.parse(parts.map((p) => (typeof p === 'string' ? p : 'BUCKET')).join(''))
      expect(call).toMatchObject({
        service: 'S3',
        action: 'putObject',
        parameters: { Bucket: 'BUCKET', Key: 'chain-owners.json', IfNoneMatch: '*' },
        ignoreErrorCodesMatching: 'PreconditionFailed',
      })
      expect(JSON.parse(call.parameters.Body)).toEqual({
        chains: Object.fromEntries(
          SUPPORTED_CHAINS.map((chainId) => [chainId.toString(), { posting: 'legacy', tracking: 'legacy' }])
        ),
      })
    })

    it('alarms to Slack when it stays unreadable for two periods, on the metric the readers emit', () => {
      beta.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'GoudaService-SEV3-ChainOwnersUnreadable',
        Namespace: 'Uniswap',
        MetricName: 'ChainOwnersUnreadable',
        // powertoolsMetric's default dimension (lib/Metrics.ts), not the embedded-metrics `Service`.
        Dimensions: [{ Name: 'service', Value: 'GoudaService' }],
        Statistic: 'Sum',
        Period: 300,
        Threshold: 1,
        EvaluationPeriods: 2,
        DatapointsToAlarm: 2,
        TreatMissingData: 'notBreaching',
        AlarmActions: [CHATBOT_ARN],
      })
    })

    it('tells both post Lambdas and the tracker where it is, and lets them read only the file', () => {
      const fns = beta.findResources('AWS::Lambda::Function')
      for (const prefix of ['PostOrder', 'PostLimitOrder']) {
        const entry = Object.entries(fns).find(([id]) => id.startsWith(prefix))
        expect(entry?.[1].Properties.Environment.Variables.CHAIN_OWNERS_BUCKET).toEqual(bucketRef())
      }
      // The tracker Lambda is in the nested Step Functions stack; the name goes in as a parameter.
      const sfnStacks = Object.entries(beta.findResources('AWS::CloudFormation::Stack')).filter(([id]) =>
        id.includes('SfnStack')
      )
      expect(sfnStacks).toHaveLength(1)
      expect(Object.values(sfnStacks[0][1].Properties.Parameters)).toContainEqual(bucketRef())

      const statements = Object.values(beta.findResources('AWS::IAM::Policy')).flatMap(
        (p) => p.Properties.PolicyDocument.Statement
      )
      const reads = statements.filter((st: any) => JSON.stringify(st.Resource).includes('/chain-owners.json'))
      expect(reads).toContainEqual(expect.objectContaining({ Action: 's3:GetObject', Effect: 'Allow' }))
      for (const st of reads.filter((st: any) => st.Action === 's3:GetObject')) {
        expect(JSON.stringify(st.Resource)).not.toContain('/*')
      }
    })
  })
})
