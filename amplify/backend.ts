import { defineBackend } from '@aws-amplify/backend';
import { Aspects, CfnResource, RemovalPolicy, Stack, TagManager, Tags, type IAspect } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { CfnFunction } from 'aws-cdk-lib/aws-lambda';
import { CfnLogGroup } from 'aws-cdk-lib/aws-logs';
import { Choice, Condition, DefinitionBody, IntegrationPattern, JsonPath, Pass, StateMachine, StateMachineType, Succeed, TaskInput, Timeout, Wait, WaitTime } from 'aws-cdk-lib/aws-stepfunctions';
import { LambdaInvoke } from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import type { IConstruct } from 'constructs';
import { auth } from './auth/resource';
import { data } from './data/resource';
import { lifecycle } from './functions/lifecycle/resource';
import { mutations } from './functions/mutations/resource';
import { simulate } from './functions/simulate/resource';

const backend = defineBackend({ auth, data, mutations, simulate, lifecycle });

// R1: every resource in every nested stack carries project=winter-hacks.
Tags.of(backend.stack).add('project', 'winter-hacks');

// The mutations Lambda writes the model tables directly (conditional transactions).
const tables = backend.data.resources.tables;
const tableNames: Record<string, string> = {};
for (const model of ['Spot', 'Van', 'Shelter', 'Event']) {
  tables[model].grantReadWriteData(backend.mutations.resources.lambda);
  backend.mutations.addEnvironment(`${model.toUpperCase()}_TABLE`, tables[model].tableName);
  tableNames[model] = tables[model].tableName;
}
// simulateNight/compareNights: read shelters, and cache results in their own table (not an
// Amplify model, so it is never exposed through AppSync). On-demand; edited results expire via TTL.
const simLambda = backend.simulate.resources.lambda;
const simCache = new Table(Stack.of(simLambda), 'SimCache', {
  partitionKey: { name: 'key', type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  timeToLiveAttribute: 'expiresAt',
  removalPolicy: RemovalPolicy.DESTROY, // a cache: safe to drop with the stack
});
simCache.grantReadWriteData(simLambda);
tables.Shelter.grantReadData(simLambda);
backend.simulate.addEnvironment('SIMCACHE_TABLE', simCache.tableName);
backend.simulate.addEnvironment('SHELTER_TABLE', tables.Shelter.tableName);
tableNames.SimCache = simCache.tableName;

// Fill the cache on every deploy: the public replay only reads precomputed results (§6.4), and the
// cache key changes with the engine version and the shelter data. Async invoke, so a slow precompute
// never holds up the deploy; already-cached results are skipped. The helper Lambda gets 1-day logs
// and the project tag from the aspects below, and may only invoke the simulate Lambda.
// shortcut: the whole precompute runs in one 30 s invoke, fine for the stub; switch to one invoke per night when /core's simulate() lands.
new AwsCustomResource(Stack.of(simLambda), 'SimPrecompute', {
  onUpdate: { // also runs on create
    service: 'Lambda',
    action: 'invoke',
    parameters: {
      FunctionName: simLambda.functionName,
      InvocationType: 'Event',
      Payload: JSON.stringify({ precompute: true, deploy: new Date().toISOString() }), // changes every deploy
    },
    physicalResourceId: PhysicalResourceId.of('simulate-precompute'),
  },
  policy: AwsCustomResourcePolicy.fromStatements([
    new PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [simLambda.functionArn] }),
  ]),
  installLatestAwsSdk: false,
});

// ---- Case lifecycle (§4.4, §6.5): one Standard execution per case, started with { spotId, timeScale }.
// Offer → (no accept in 3 min) amber → (5 min if risk ≥ 50, else 10 min) reassign: van blocked, bed kept → offer the next van.
// No van at all → red, retried up to 4 times, then left with the operator. Every step goes through AppSync (caseStep) so
// onChange fires; acceptOffer / recordOutcome resume the waiting task. Waits come from the plan step, already × timeScale.
const lifecycleFn = backend.lifecycle.resources.lambda;
const sfStack = Stack.of(lifecycleFn);
tables.Spot.grantReadData(lifecycleFn);
backend.lifecycle.addEnvironment('SPOT_TABLE', tables.Spot.tableName);
const step = (id: string, name: string, wait: boolean, timeoutPath?: string) =>
  new LambdaInvoke(sfStack, id, {
    lambdaFunction: lifecycleFn,
    payload: TaskInput.fromObject({
      spotId: JsonPath.stringAt('$.spotId'), step: name, timeScale: JsonPath.numberAt('$.timeScale'),
      ...(wait ? { token: JsonPath.taskToken } : {}),
    }),
    // CDK forbids payloadResponseOnly together with an integrationPattern, so set exactly one of them.
    ...(wait ? { integrationPattern: IntegrationPattern.WAIT_FOR_TASK_TOKEN } : { payloadResponseOnly: true }),
    resultPath: name === 'plan' ? '$.t' : '$.r',
    ...(timeoutPath ? { taskTimeout: Timeout.at(timeoutPath) } : {}),
  });
const done = new Succeed(sfStack, 'Done');
const leftWithOperator = new Succeed(sfStack, 'LeftWithOperator', { comment: 'still red after the retries: the operator has the case' });
const planStep = step('Plan', 'plan', false);
const offerStep = step('Offer', 'offer', true, '$.t.offer');
const remindStep = step('Remind', 'remind', true, '$.t.remind');
const reassignStep = step('Reassign', 'reassign', false);
const awaitOutcome = step('AwaitOutcome', 'await_outcome', true, '$.t.outcome');
const red = new Pass(sfStack, 'Red', { parameters: {
  'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', 't.$': '$.t', 'redTries.$': 'States.MathAdd($.redTries, 1)' } });
const redWait = new Wait(sfStack, 'RedRetryWait', { time: WaitTime.secondsPath('$.t.redRetry') });
red.next(new Choice(sfStack, 'RetryRed?').when(Condition.numberGreaterThanEquals('$.redTries', 4), leftWithOperator).otherwise(redWait));
redWait.next(planStep);
awaitOutcome.addCatch(done, { errors: ['States.Timeout'], resultPath: '$.err' }).next(done);
offerStep.addCatch(remindStep, { errors: ['States.Timeout'], resultPath: '$.err' });
remindStep.addCatch(reassignStep, { errors: ['States.Timeout'], resultPath: '$.err' });
remindStep.next(awaitOutcome); // accepted during amber, or NOT_OFFERED (accepted in the gap)
reassignStep.next(new Choice(sfStack, 'Reassigned?').when(Condition.stringEquals('$.r.code', 'OK'), planStep).otherwise(awaitOutcome));
planStep.next(offerStep);
offerStep.next(new Choice(sfStack, 'Offered?')
  .when(Condition.stringEquals('$.r.result', 'accepted'), awaitOutcome)
  .when(Condition.stringEquals('$.r.result', 'NO_VAN'), red)
  .otherwise(done)); // NOT_OPEN: the case was already handled
const caseLifecycle = new StateMachine(sfStack, 'CaseLifecycle', {
  stateMachineType: StateMachineType.STANDARD,
  definitionBody: DefinitionBody.fromChainable(
    new Pass(sfStack, 'Start', { parameters: { 'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', redTries: 0 } }).next(planStep)),
});
caseLifecycle.grantTaskResponse(backend.mutations.resources.lambda);

// Table names in amplify_outputs.json, for the concurrency tests (names only, not secrets).
backend.addOutput({ custom: { tables: tableNames, caseLifecycleArn: caseLifecycle.stateMachineArn } });

// R1: 1-day log retention on every Lambda, including Amplify/CDK helper Lambdas that
// would otherwise create never-expiring /aws/lambda/* log groups on first run.
class OneDayLambdaLogs implements IAspect {
  visit(node: IConstruct) {
    if (!(node instanceof CfnResource) || node.cfnResourceType !== 'AWS::Lambda::Function') return;
    // Skip only functions that already name a log group; a loggingConfig with just a log format still logs to a never-expiring default group.
    if (node instanceof CfnFunction && (node.loggingConfig as CfnFunction.LoggingConfigProperty | undefined)?.logGroup) return;
    const logs = new CfnLogGroup(node.node.scope!, `${node.node.id}OneDayLogs`, {
      retentionInDays: 1,
      tags: [{ key: 'project', value: 'winter-hacks' }],
    });
    logs.applyRemovalPolicy(RemovalPolicy.DESTROY); // branch deploys reject stateful resources without one
    node.addPropertyOverride('LoggingConfig.LogGroup', logs.ref);
  }
}
Aspects.of(backend.stack).add(new OneDayLambdaLogs());

// R1: Tags.of() can't reach resources built as raw CfnResource (CDK's S3 auto-delete provider
// role + Lambda, Amplify's table-waiter state machine), so tag those with a property override.
const RAW_TAGGABLE = new Set(['AWS::IAM::Role', 'AWS::Lambda::Function', 'AWS::StepFunctions::StateMachine']);
class TagRawResources implements IAspect {
  visit(node: IConstruct) {
    if (!(node instanceof CfnResource) || !RAW_TAGGABLE.has(node.cfnResourceType) || TagManager.isTaggable(node)) return;
    node.addPropertyOverride('Tags', [{ Key: 'project', Value: 'winter-hacks' }]);
  }
}
Aspects.of(backend.stack).add(new TagRawResources());
