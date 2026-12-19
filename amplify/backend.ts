import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { defineBackend } from '@aws-amplify/backend';
import { Aspects, CfnResource, Duration, RemovalPolicy, Stack, TagManager, Tags, type IAspect } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Policy, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { CfnRouteCalculator } from 'aws-cdk-lib/aws-location';
import { CfnFunction, EventSourceMapping, FilterCriteria, FilterRule, StartingPosition } from 'aws-cdk-lib/aws-lambda';
import { CfnLogGroup } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import { DefinitionBody, StateMachine, StateMachineType } from 'aws-cdk-lib/aws-stepfunctions';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import type { IConstruct } from 'constructs';
import { auth } from './auth/resource';
import { caseStart } from './functions/case-start/resource';
import { dispatch } from './functions/dispatch/resource';
import { data } from './data/resource';
import { caseLifecycleChain } from './functions/lifecycle/machine';
import { lifecycle } from './functions/lifecycle/resource';
import { mutations } from './functions/mutations/resource';
import { replay } from './functions/replay/resource';
import { FIXED_NIGHTS } from './functions/simulate/contract';
import { simulate } from './functions/simulate/resource';
import { voice } from './functions/voice/resource';

const backend = defineBackend({ auth, data, mutations, simulate, lifecycle, caseStart, dispatch, replay, voice });

// R1: every resource in every nested stack carries project=winter-hacks.
Tags.of(backend.stack).add('project', 'winter-hacks');
// No self sign-up: only the team creates accounts (admin-create-user), so a stranger can't add users or monthly active users.
backend.auth.resources.cfnResources.cfnUserPool.adminCreateUserConfig = { allowAdminCreateUserOnly: true };

// The mutations Lambda writes the model tables directly (conditional transactions).
const tables = backend.data.resources.tables;
const tableNames: Record<string, string> = {};
for (const model of ['Spot', 'Van', 'Shelter', 'Event', 'Report']) {
  tables[model].grantReadWriteData(backend.mutations.resources.lambda);
  backend.mutations.addEnvironment(`${model.toUpperCase()}_TABLE`, tables[model].tableName);
  tableNames[model] = tables[model].tableName;
}
// getStatus queries the Report table by statusToken: Amplify's table grants above don't cover its indexes.
backend.mutations.resources.lambda.addToRolePolicy(new PolicyStatement({ actions: ['dynamodb:Query'], resources: [`${tables.Report.tableArn}/index/*`] }));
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
// The engine version in every cache key: a hash of /core and the replay weather, so changing either recomputes the
// replays. Line endings normalised, so a Windows and a Linux build of the same code agree.
const engine = createHash('sha256');
const read = (p: string) => engine.update(readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
for (const f of readdirSync(new URL('../core/src/', import.meta.url)).filter((x) => x.endsWith('.ts')).sort()) read(`../core/src/${f}`);
read('../data/weather/replay-nights.json');
backend.simulate.addEnvironment('ENGINE_VERSION', `core-${engine.digest('hex').slice(0, 12)}`);
// submitReport's public daily cap: one counter item per IST day in the same table (key cap#report#<day>), TTL-removed.
simCache.grantReadWriteData(backend.mutations.resources.lambda);
backend.mutations.addEnvironment('COUNTER_TABLE', simCache.tableName);

// One HERE route calculator for /desk's getRoute (R1 19 Dec): Car routes, $0.50 per 1,000, capped at 200 a day in the handler.
const mutationsFn = backend.mutations.resources.lambda;
const routes = new CfnRouteCalculator(Stack.of(mutationsFn), 'Routes', { calculatorName: `${Stack.of(mutationsFn).stackName}-routes`, dataSource: 'Here' });
backend.mutations.addEnvironment('ROUTE_CALCULATOR', routes.calculatorName);
mutationsFn.addToRolePolicy(new PolicyStatement({ actions: ['geo:CalculateRoute'], resources: [routes.attrCalculatorArn] }));

// Fill the cache on every deploy: the public replay only reads precomputed results (§6.4), and the
// cache key changes with the engine version and the shelter data. One async invoke per night (40 runs each,
// well inside the 30 s timeout), so a slow precompute never holds up the deploy; already-cached results are
// skipped. The helper Lambda gets 1-day logs and the project tag from the aspects below, and may only invoke
// the simulate Lambda.
FIXED_NIGHTS.forEach((date, i) =>
  new AwsCustomResource(Stack.of(simLambda), i === 0 ? 'SimPrecompute' : `SimPrecompute${date.replace(/-/g, '')}`, {
    onUpdate: { // also runs on create
      service: 'Lambda',
      action: 'invoke',
      parameters: {
        FunctionName: simLambda.functionName,
        InvocationType: 'Event',
        Payload: JSON.stringify({ precompute: true, date, deploy: new Date().toISOString() }), // changes every deploy
      },
      physicalResourceId: PhysicalResourceId.of(`simulate-precompute-${date}`),
    },
    policy: AwsCustomResourcePolicy.fromStatements([
      new PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [simLambda.functionArn] }),
    ]),
    installLatestAwsSdk: false,
  }));

// ---- Case lifecycle (§4.4, §6.5): the chain lives in functions/lifecycle/machine.ts.
const lifecycleFn = backend.lifecycle.resources.lambda;
const sfStack = Stack.of(lifecycleFn);
tables.Spot.grantReadData(lifecycleFn);
backend.lifecycle.addEnvironment('SPOT_TABLE', tables.Spot.tableName);
const caseLifecycle = new StateMachine(sfStack, 'CaseLifecycle', {
  stateMachineType: StateMachineType.STANDARD,
  definitionBody: DefinitionBody.fromChainable(caseLifecycleChain(sfStack, lifecycleFn)),
});
caseLifecycle.grantTaskResponse(backend.mutations.resources.lambda);

// Start: every Spot inserted as `open` starts its case's execution (case-start reads the Spot stream, which Amplify already
// enables). The filter runs in the Lambda service, so other Spot writes never invoke the function.
const caseStartFn = backend.caseStart.resources.lambda;
caseLifecycle.grantStartExecution(caseStartFn);
backend.caseStart.addEnvironment('CASE_LIFECYCLE_ARN', caseLifecycle.stateMachineArn);
const streamRead = tables.Spot.grantStreamRead(caseStartFn);
const spotStream = new EventSourceMapping(sfStack, 'CaseStartOnNewSpot', {
  target: caseStartFn,
  eventSourceArn: tables.Spot.tableStreamArn!,
  startingPosition: StartingPosition.LATEST,
  batchSize: 10,
  reportBatchItemFailures: true, // a failed start is retried on its own; the other new cases in its batch start anyway
  retryAttempts: 2, // shortcut: after 2 retries a start is dropped (logged); the spot stays open on the desk. Add a DLQ if it ever happens.
  filters: [FilterCriteria.filter({ eventName: FilterRule.isEqual('INSERT'), dynamodb: { NewImage: { status: { S: FilterRule.isEqual('open') } } } })],
});
streamRead.applyBefore(spotStream);

// Dispatcher (/core dispatch(), §4.3): runs when a spot becomes open (new, or reassigned) or a van becomes idle
// ("I'm available", outcome recorded). Filtered in the Lambda service: its own writes (risk, holds, offers) never
// match, so it can't trigger itself. It writes through dispatchSpot (AppSync) so onChange fires.
const dispatchFn = backend.dispatch.resources.lambda;
for (const model of ['Spot', 'Van', 'Shelter', 'Report']) {
  tables[model].grantReadData(dispatchFn);
  backend.dispatch.addEnvironment(`${model.toUpperCase()}_TABLE`, tables[model].tableName);
}
const becomes = (status: string) => [
  FilterCriteria.filter({ eventName: FilterRule.isEqual('INSERT'), dynamodb: { NewImage: { status: { S: FilterRule.isEqual(status) } } } }),
  FilterCriteria.filter({ eventName: FilterRule.isEqual('MODIFY'),
    dynamodb: { OldImage: { status: { S: FilterRule.notEquals(status) } }, NewImage: { status: { S: FilterRule.isEqual(status) } } } }),
];
for (const [model, status] of [['Spot', 'open'], ['Van', 'idle']] as const) {
  const read = tables[model].grantStreamRead(dispatchFn);
  read.applyBefore(new EventSourceMapping(sfStack, `DispatchOn${model}`, {
    target: dispatchFn, eventSourceArn: tables[model].tableStreamArn!, startingPosition: StartingPosition.LATEST,
    batchSize: 10, retryAttempts: 2, filters: becomes(status),
  }));
}

// Live replay: the run item lives in SimCache. The replay Lambda resolves startReplay/stopReplay/getReplay and, invoked
// asynchronously by itself, feeds the night's reports (through the mutations code: ingest) and plays the crews.
const replayFn = backend.replay.resources.lambda;
for (const model of ['Spot', 'Van', 'Shelter', 'Event', 'Report']) {
  tables[model].grantReadWriteData(replayFn);
  backend.replay.addEnvironment(`${model.toUpperCase()}_TABLE`, tables[model].tableName);
}
simCache.grantReadWriteData(replayFn);
backend.replay.addEnvironment('COUNTER_TABLE', simCache.tableName);
backend.replay.addEnvironment('CASE_LIFECYCLE_ARN', caseLifecycle.stateMachineArn);
replayFn.addToRolePolicy(new PolicyStatement({ actions: ['states:ListExecutions'], resources: [caseLifecycle.stateMachineArn] }));
replayFn.addToRolePolicy(new PolicyStatement({ actions: ['states:StopExecution'],
  resources: [`arn:aws:states:${sfStack.region}:${sfStack.account}:execution:${caseLifecycle.stateMachineName}:*`] }));
replayFn.addToRolePolicy(new PolicyStatement({ actions: ['dynamodb:Query'], resources: [`${tables.Report.tableArn}/index/*`] }));
// Self-invoke (the feeder hands over before its 15-min limit). A separate policy, not the role's default one: the
// function waits for its default policy, so naming its own ARN there would be a dependency cycle.
new Policy(sfStack, 'ReplaySelfInvoke', { roles: [replayFn.role!], statements: [new PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [replayFn.functionArn] })] });
// The run decides the replay clock and time scale: the mutations, dispatcher and case-start Lambdas read it.
for (const fn of [backend.dispatch, backend.caseStart]) {
  simCache.grantReadData(fn.resources.lambda);
  fn.addEnvironment('COUNTER_TABLE', simCache.tableName);
}

// splitGroup leaves the spot open (no stream trigger), so the mutations Lambda starts the dispatcher itself (async). A separate
// policy, as for the replay's self-invoke, so the mutations function never waits on the dispatcher's ARN in its own policy.
backend.mutations.addEnvironment('DISPATCH_FUNCTION', dispatchFn.functionName);
new Policy(sfStack, 'MutationsStartDispatch', { roles: [backend.mutations.resources.lambda.role!],
  statements: [new PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [dispatchFn.functionArn] })] });

// caseStep / dispatchSpot / deskNotice / reportChange accept only these roles (the replay Lambda calls reportChange through ingest),
// checked in the mutations Lambda on top of the schema rule.
backend.mutations.addEnvironment('BACKEND_ROLES', [lifecycleFn, dispatchFn, backend.mutations.resources.lambda, replayFn].map((fn) => fn.role!.roleName).join(','));

// A new report (submitReport): re-dispatch, so a person merged into an existing spot gets a bed hold too.
tables.Report.grantStreamRead(dispatchFn).applyBefore(new EventSourceMapping(sfStack, 'DispatchOnReport', {
  target: dispatchFn, eventSourceArn: tables.Report.tableStreamArn!, startingPosition: StartingPosition.LATEST,
  batchSize: 10, retryAttempts: 2, filters: [FilterCriteria.filter({ eventName: FilterRule.isEqual('INSERT') })],
}));

// getOfferVoice (§6.7, R1): Polly synthesises each distinct job line once; the MP3 is cached in a private bucket by text
// hash and served through a 15-min presigned URL. SSE-S3 (no KMS), TLS only, no public access; clips expire after 30 days.
const voiceFn = backend.voice.resources.lambda;
const voiceBucket = new Bucket(Stack.of(voiceFn), 'VoiceCache', {
  blockPublicAccess: BlockPublicAccess.BLOCK_ALL, encryption: BucketEncryption.S3_MANAGED, enforceSSL: true,
  lifecycleRules: [{ expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(1) }],
  removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true, // a cache: emptied and dropped with the stack (sandbox delete works)
});
voiceBucket.grantRead(voiceFn, 'voice/*'); // includes ListBucket, so a missing clip is a 404 (not cached), not a 403
voiceBucket.grantPut(voiceFn, 'voice/*');
voiceFn.addToRolePolicy(new PolicyStatement({ actions: ['polly:SynthesizeSpeech'], resources: ['*'] })); // Polly scopes only lexicons; we use none
tables.Spot.grantReadData(voiceFn);
tables.Shelter.grantReadData(voiceFn);
backend.voice.addEnvironment('SPOT_TABLE', tables.Spot.tableName);
backend.voice.addEnvironment('SHELTER_TABLE', tables.Shelter.tableName);
backend.voice.addEnvironment('VOICE_BUCKET', voiceBucket.bucketName);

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
