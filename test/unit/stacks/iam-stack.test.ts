import * as cdk from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import * as aws_dynamo from 'aws-cdk-lib/aws-dynamodb'
import {
  BACKEND_ACCOUNTS,
  BACKEND_ROLE_NAME_PATTERN,
  crossAccountRoleName,
  FILLS_PUT_ACTIONS,
  IamStack,
  ORDERS_WRITE_ACTIONS,
  OWNER_FILE_READ_ACTIONS,
  POSTED_ORDERS_PUT_ACTIONS,
  SHADOW_READ_ACTIONS,
  START_TRACKING_ACTIONS,
  STREAM_READ_ACTIONS,
  WEBHOOK_LIST_READ_ACTIONS,
  webhookListLocation,
} from '../../../bin/stacks/iam-stack'
import { STAGE } from '../../../lib/util/stage'

const STATE_MACHINE_ARNS = [
  'arn:aws:states:us-east-2:316116520258:stateMachine:Tracking-1',
  'arn:aws:states:us-east-2:316116520258:stateMachine:Tracking-8453',
]

function buildTemplate(stage: STAGE): Template {
  const app = new cdk.App()
  const parent = new cdk.Stack(app, 'TestParent')
  const table = (id: string, name: string) =>
    new aws_dynamo.Table(parent, id, {
      tableName: name,
      partitionKey: { name: 'orderHash', type: aws_dynamo.AttributeType.STRING },
      stream: aws_dynamo.StreamViewType.NEW_IMAGE,
    })
  const noncesTable = new aws_dynamo.Table(parent, 'Nonces', {
    tableName: 'Nonces',
    partitionKey: { name: 'offerer', type: aws_dynamo.AttributeType.STRING },
  })
  const stack = new IamStack(parent, 'TestIamStack', {
    stage,
    ordersTable: table('Orders', 'Orders'),
    limitOrdersTable: table('LimitOrders', 'LimitOrders'),
    noncesTable,
    trackingStateMachineArns: STATE_MACHINE_ARNS,
  })
  return Template.fromStack(stack)
}

type Statement = {
  Sid?: string
  Effect: string
  Action: string | string[]
  Resource: unknown
  Principal?: { AWS?: unknown }
  Condition?: Record<string, Record<string, unknown>>
}

function statementsOf(template: Template, logicalIdPattern: RegExp): Statement[] {
  const policies = template.findResources('AWS::IAM::Policy')
  const matching = Object.entries(policies).filter(([id]) => logicalIdPattern.test(id))
  expect(matching).toHaveLength(1)
  return matching[0][1].Properties.PolicyDocument.Statement as Statement[]
}

function actionsOf(statements: Statement[]): string[] {
  return statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])).sort()
}

function withAction(statements: Statement[], action: string): Statement {
  const matching = statements.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(action))
  expect(matching).toHaveLength(1)
  return matching[0]
}

function resourcesOf(statement: Statement): unknown[] {
  return Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource]
}

// The owner file's ARN is built from the deploying account, so it renders as a join on AWS::AccountId.
function expectOwnerFileOnly(statement: Statement) {
  const resources = resourcesOf(statement)
  expect(resources).toHaveLength(1)
  const rendered = JSON.stringify(resources[0])
  expect(rendered).toContain('arn:aws:s3:::uniswapx-chain-owners-')
  expect(rendered).toContain('AWS::AccountId')
  expect(rendered).toContain('/chain-owners.json')
  // Only a bucket this account owns: a squatted bucket with the derived name is never read.
  expect(statement.Condition).toEqual({ StringEquals: { 's3:ResourceAccount': { Ref: 'AWS::AccountId' } } })
}

// The write role has two s3:GetObject statements; the webhook list's carries a Sid, the owner file's doesn't.
const WEBHOOK_LIST_SID = 'ReadWebhookList'

function ownerFileStatement(statements: Statement[]): Statement {
  return withAction(
    statements.filter((s) => s.Sid !== WEBHOOK_LIST_SID),
    's3:GetObject'
  )
}

function webhookListStatement(statements: Statement[]): Statement {
  const matching = statements.filter((s) => s.Sid === WEBHOOK_LIST_SID)
  expect(matching).toHaveLength(1)
  return matching[0]
}

// The write role has two Firehose put statements with the same actions, one per stream.
function streamPutStatement(statements: Statement[], streamName: string): Statement {
  const matching = statements.filter(
    (s) =>
      actionsOf([s]).includes('firehose:PutRecordBatch') &&
      JSON.stringify(s.Resource).includes(`:deliverystream/${streamName}"`)
  )
  expect(matching).toHaveLength(1)
  return matching[0]
}

// This account's stream, by name: the ARN renders as a join on the deploying account and region.
function expectStreamOnly(statement: Statement, streamName: string) {
  const resources = resourcesOf(statement)
  expect(resources).toHaveLength(1)
  const rendered = JSON.stringify(resources[0])
  expect(rendered).toContain(':firehose:')
  expect(rendered).toContain('AWS::AccountId')
  expect(rendered).toContain(`:deliverystream/${streamName}"`)
}

describe('IamStack', () => {
  const prod = buildTemplate(STAGE.PROD)

  it('creates exactly the two roles the backend service assumes, with stable names', () => {
    prod.resourceCountIs('AWS::IAM::Role', 2)
    prod.hasResourceProperties('AWS::IAM::Role', { RoleName: crossAccountRoleName(STAGE.PROD, 'shadow-read') })
    prod.hasResourceProperties('AWS::IAM::Role', { RoleName: crossAccountRoleName(STAGE.PROD, 'orders-write') })
    expect(crossAccountRoleName(STAGE.PROD, 'shadow-read')).toEqual('uniswapx-shadow-read-prod')
    expect(crossAccountRoleName(STAGE.BETA, 'orders-write')).toEqual('uniswapx-orders-write-beta')
  })

  it('lets only the uniswapx ECS task role in the stage-matched backend account assume either role', () => {
    expect(BACKEND_ACCOUNTS[STAGE.PROD]).toEqual(['654200013602'])
    for (const role of Object.values(prod.findResources('AWS::IAM::Role'))) {
      const statements = role.Properties.AssumeRolePolicyDocument.Statement as Statement[]
      expect(statements).toHaveLength(1)
      const [trust] = statements
      expect(trust.Action).toEqual('sts:AssumeRole')
      expect(trust.Effect).toEqual('Allow')
      // Account root as principal, narrowed to the service's own task roles by name.
      expect(JSON.stringify(trust.Principal?.AWS)).toContain(':654200013602:root')
      expect(trust.Condition).toEqual({
        ArnLike: { 'aws:PrincipalArn': `arn:aws:iam::654200013602:role/${BACKEND_ROLE_NAME_PATTERN}` },
      })
    }
  })

  it('beta trusts the backend dev and staging accounts, each pinned to its own task role pattern, never prod', () => {
    const beta = buildTemplate(STAGE.BETA)
    expect(BACKEND_ACCOUNTS[STAGE.BETA]).toEqual(['411170392337', '413367642260'])
    for (const role of Object.values(beta.findResources('AWS::IAM::Role'))) {
      const statements = role.Properties.AssumeRolePolicyDocument.Statement as Statement[]
      expect(statements).toHaveLength(2)
      const seen = statements.map((trust) => {
        const principal = JSON.stringify(trust.Principal?.AWS)
        const account = (principal.match(/:(\d{12}):root/) as RegExpMatchArray)[1]
        // The condition on each statement names only the account that statement trusts.
        expect(trust.Condition).toEqual({
          ArnLike: { 'aws:PrincipalArn': `arn:aws:iam::${account}:role/${BACKEND_ROLE_NAME_PATTERN}` },
        })
        return account
      })
      expect(seen.sort()).toEqual(['411170392337', '413367642260'])
      expect(JSON.stringify(role)).not.toContain('654200013602')
    }
  })

  it('shadow-read: reads on the three tables, Orders + LimitOrders indexes and streams, and the owner file', () => {
    const statements = statementsOf(prod, /ShadowRead/)
    expect(statements).toHaveLength(3)
    expect(actionsOf(statements)).toEqual(
      [...SHADOW_READ_ACTIONS, ...STREAM_READ_ACTIONS, ...OWNER_FILE_READ_ACTIONS].sort()
    )
    // Table statement: Orders and LimitOrders with their index wildcards, plus Nonces (no indexes).
    const tableStmt = withAction(statements, 'dynamodb:Query')
    expect(resourcesOf(tableStmt)).toHaveLength(5)
    expect(JSON.stringify(tableStmt.Resource)).toContain('/index/*')
    expect(JSON.stringify(tableStmt.Resource)).toContain('Nonces')
    // Stream statement: the two order-table stream ARNs only.
    const streamStmt = withAction(statements, 'dynamodb:GetRecords')
    expect(resourcesOf(streamStmt)).toHaveLength(2)
    expect(JSON.stringify(streamStmt.Resource)).toContain('StreamArn')
    expect(JSON.stringify(streamStmt.Resource)).not.toContain('Nonces')
    expectOwnerFileOnly(withAction(statements, 's3:GetObject'))
  })

  it('orders-write: conditional writes on the three tables, starting a tracking run, the owner file, the webhook list and the posted-orders and fills streams', () => {
    const statements = statementsOf(prod, /OrdersWrite/)
    expect(statements).toHaveLength(6)
    expect(actionsOf(statements)).toEqual(
      [
        ...ORDERS_WRITE_ACTIONS,
        ...START_TRACKING_ACTIONS,
        ...OWNER_FILE_READ_ACTIONS,
        ...WEBHOOK_LIST_READ_ACTIONS,
        ...POSTED_ORDERS_PUT_ACTIONS,
        ...FILLS_PUT_ACTIONS,
      ].sort()
    )
    const tableStmt = withAction(statements, 'dynamodb:PutItem')
    expect(resourcesOf(tableStmt)).toHaveLength(5)
    expect(JSON.stringify(tableStmt.Resource)).toContain('Nonces')
    // Exactly the tracking state machines, never a wildcard.
    expect(withAction(statements, 'states:StartExecution').Resource).toEqual(STATE_MACHINE_ARNS)
    expectOwnerFileOnly(ownerFileStatement(statements))
  })

  it('orders-write reads only the webhook list object of its own stage, in a bucket this account owns', () => {
    // The object the stage's post and notification Lambdas read (post-order/lambda.ts, order-notification/injector.ts).
    expect(webhookListLocation(STAGE.PROD)).toEqual({
      bucket: 'order-webhook-notification-config-prod-1',
      key: 'production.json',
    })
    expect(webhookListLocation(STAGE.BETA)).toEqual({
      bucket: 'order-webhook-notification-config-beta-1',
      key: 'beta.json',
    })
    const cases: [Template, string][] = [
      [prod, 'arn:aws:s3:::order-webhook-notification-config-prod-1/production.json'],
      [buildTemplate(STAGE.BETA), 'arn:aws:s3:::order-webhook-notification-config-beta-1/beta.json'],
    ]
    for (const [template, arn] of cases) {
      const statement = webhookListStatement(statementsOf(template, /OrdersWrite/))
      expect(statement.Action).toEqual('s3:GetObject')
      // One object, never the bucket or a prefix: each bucket also holds the other stage's list.
      expect(statement.Resource).toEqual(arn)
      expect(statement.Condition).toEqual({ StringEquals: { 's3:ResourceAccount': { Ref: 'AWS::AccountId' } } })
    }
  })

  it('orders-write puts records only on the posted-orders stream of its own stage', () => {
    const cases: [Template, string][] = [
      [prod, 'GoudaService-prod-PostedOrdersDirect'],
      [buildTemplate(STAGE.BETA), 'GoudaService-beta-PostedOrdersDirect'],
    ]
    for (const [template, streamName] of cases) {
      const statement = streamPutStatement(statementsOf(template, /OrdersWrite/), streamName)
      expect(statement.Action).toEqual([...POSTED_ORDERS_PUT_ACTIONS])
      expectStreamOnly(statement, streamName)
    }
  })

  it('orders-write puts records only on the fills direct stream of its own stage', () => {
    const cases: [Template, string][] = [
      [prod, 'GoudaService-prod-FillsDirect'],
      [buildTemplate(STAGE.BETA), 'GoudaService-beta-FillsDirect'],
    ]
    for (const [template, streamName] of cases) {
      const statement = streamPutStatement(statementsOf(template, /OrdersWrite/), streamName)
      expect(statement.Action).toEqual([...FILLS_PUT_ACTIONS])
      expectStreamOnly(statement, streamName)
    }
  })

  it('orders-write reaches the two direct streams and no other: not the log-fed fills stream, no wildcard', () => {
    const puts = statementsOf(prod, /OrdersWrite/).filter((s) => actionsOf([s]).includes('firehose:PutRecord'))
    expect(puts).toHaveLength(2)
    const names = puts
      .flatMap(resourcesOf)
      .map((r) => (JSON.stringify(r).match(/:deliverystream\/([^"]*)"/) as RegExpMatchArray)[1])
    expect(names.sort()).toEqual(['GoudaService-prod-FillsDirect', 'GoudaService-prod-PostedOrdersDirect'])
  })

  it('shadow-read gets neither the webhook list nor either stream', () => {
    const rendered = JSON.stringify(statementsOf(prod, /ShadowRead/))
    expect(rendered).not.toContain('order-webhook-notification-config')
    expect(rendered).not.toContain('firehose')
  })

  it('reaches Nonces by its own table ARN only, with no index or stream', () => {
    const all = Object.values(prod.findResources('AWS::IAM::Policy')).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as Statement[]
    )
    const nonceResources = all.flatMap(resourcesOf).filter((r) => JSON.stringify(r).includes('Nonces'))
    expect(nonceResources).toHaveLength(2)
    for (const resource of nonceResources) {
      expect(JSON.stringify(resource)).not.toMatch(/index|Stream/)
    }
  })

  it('grants no Step Functions action but StartExecution, no S3 action but GetObject and no Firehose action but puts', () => {
    const all = Object.values(prod.findResources('AWS::IAM::Policy')).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as Statement[]
    )
    const actions = actionsOf(all)
    expect(actions.filter((a) => a.startsWith('states:'))).toEqual(['states:StartExecution'])
    expect(new Set(actions.filter((a) => a.startsWith('s3:')))).toEqual(new Set(['s3:GetObject']))
    expect(new Set(actions.filter((a) => a.startsWith('firehose:')))).toEqual(
      new Set(['firehose:PutRecord', 'firehose:PutRecordBatch'])
    )
    for (const action of actions) {
      expect(action).not.toContain('*')
    }
  })

  it('grants no Delete, Scan, BatchWrite, or table-management action on either role', () => {
    const all = Object.values(prod.findResources('AWS::IAM::Policy')).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as Statement[]
    )
    const forbidden = /dynamodb:(DeleteItem|Scan|BatchWriteItem|CreateTable|DeleteTable|UpdateTable|PutResourcePolicy)/
    for (const action of actionsOf(all)) {
      expect(action).not.toMatch(forbidden)
    }
  })

  it('trusts only the ECS task role name, not every uniswapx-prefixed role in the account', () => {
    // A bare service-prefix wildcard would also admit other services, deploy/CI roles, or anything
    // someone names with the prefix, and would bypass the backend side's cutover flag on the write role.
    expect(BACKEND_ROLE_NAME_PATTERN).toEqual('uniswapx-ecsTaskRole-*')
    for (const role of Object.values(prod.findResources('AWS::IAM::Role'))) {
      const [trust] = role.Properties.AssumeRolePolicyDocument.Statement as Statement[]
      expect(trust.Condition?.ArnLike['aws:PrincipalArn']).toMatch(/:role\/uniswapx-ecsTaskRole-\*$/)
    }
  })

  it('refuses to be created without tracking state machines to grant on', () => {
    const app = new cdk.App()
    const parent = new cdk.Stack(app, 'TestParent')
    const table = (id: string) =>
      new aws_dynamo.Table(parent, id, {
        partitionKey: { name: 'orderHash', type: aws_dynamo.AttributeType.STRING },
        stream: aws_dynamo.StreamViewType.NEW_IMAGE,
      })
    expect(
      () =>
        new IamStack(parent, 'TestIamStack', {
          stage: STAGE.PROD,
          ordersTable: table('Orders'),
          limitOrdersTable: table('LimitOrders'),
          noncesTable: table('Nonces'),
          trackingStateMachineArns: [],
        })
    ).toThrow(/no tracking state machines/)
  })

  it('refuses to be created for a stage with no backend accounts (an empty nested stack fails to deploy)', () => {
    expect(BACKEND_ACCOUNTS[STAGE.LOCAL]).toEqual([])
    expect(() => buildTemplate(STAGE.LOCAL)).toThrow(/no backend accounts to trust/)
  })

  it('exports the role ARNs so the backend side can pin them', () => {
    prod.hasOutput('ShadowReadRoleArn', Match.anyValue())
    prod.hasOutput('OrdersWriteRoleArn', Match.anyValue())
  })
})
