// Unit tests for the case lifecycle, plus one end-to-end ladder run on the yashdev sandbox (INTEGRATION=1):
// a real Step Functions execution at timeScale 1/60, driven by the real dispatcher (~16 state transitions of the 4,000 free a month).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { DescribeTableCommand, DynamoDBClient, ListTagsOfResourceCommand } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DescribeExecutionCommand, ListExecutionsCommand, SFNClient } from '@aws-sdk/client-sfn';
import { Stack } from 'aws-cdk-lib';
import { Function as LambdaFn } from 'aws-cdk-lib/aws-lambda';
import { StateGraph } from 'aws-cdk-lib/aws-stepfunctions';
import { schema } from '../../data/resource';
import { caseLifecycleChain } from './machine';
import { CHANGE, plan } from './handler';

test('plan: the §4.4 ladder in seconds, scaled by timeScale, never under 1 s', () => {
  assert.deepEqual(plan(60, 1), { offer: 180, remind: 120, noVan: 120, outcome: 21600 });
  assert.deepEqual(plan(49, 1), { offer: 180, remind: 420, noVan: 120, outcome: 21600 }, 'below 50: reassigned at 10 min');
  assert.deepEqual(plan(50, 1 / 60), { offer: 3, remind: 2, noVan: 10, outcome: 360 }, 'no-van wait floored at 10 s, so a cold dispatcher run never shows a false red');
  assert.equal(plan(10, 1 / 1000).offer, 1);
  for (const bad of [0, -1, 2, NaN]) assert.throws(() => plan(60, bad), /timeScale/);
});

test('CHANGE selects every field of the row types, so onChange subscribers never get nulls', () => {
  const sdl = schema.transform().schema;
  const fieldsOf = (type: string) => {
    const body = sdl.match(new RegExp(`type ${type}[^{]*\\{([^}]*)\\}`))![1];
    return body.split('\n').map((l) => l.trim().split(/[(:]/)[0]).filter(Boolean);
  };
  const block = (key: string) => { // text inside `key { ... }`, nested braces included
    const start = CHANGE.search(new RegExp(`\\b${key} \\{`)) + key.length + 2;
    let depth = 1, i = start;
    for (; depth; i++) depth += CHANGE[i] === '{' ? 1 : CHANGE[i] === '}' ? -1 : 0;
    return CHANGE.slice(start, i - 1);
  };
  for (const [key, type] of [['spot', 'SpotRow'], ['van', 'VanRow'], ['shelters', 'ShelterRow'], ['event', 'EventRow']]) {
    const selected = new Set(block(key).split(/[\s{}]+/));
    for (const f of fieldsOf(type)) assert.ok(selected.has(f), `${type}.${f} missing from CHANGE`);
  }
});

// The real state machine, rendered to ASL and walked with each task stubbed: a result, 'timeout' or 'fail' (follows the Catch).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
function asl() {
  const stack = new Stack();
  const chain = caseLifecycleChain(stack, LambdaFn.fromFunctionArn(stack, 'Fn', 'arn:aws:lambda:ap-southeast-2:123456789012:function:x'));
  return new StateGraph(chain.startState, 'test').toGraphJson() as { StartAt: string; States: Record<string, J> };
}
function walk(stub: (state: string, nth: number) => J | 'timeout' | 'fail') {
  const machine = asl();
  const at = (o: J, p: string) => p.slice(2).split('.').reduce((x, k) => x?.[k], o); // JSONPath '$.a.b' only
  const set = (o: J, p: string, v: J) => ({ ...o, [p.slice(2)]: v }); // ResultPath '$.x' only
  let name = machine.StartAt, data: J = { spotId: 'S', timeScale: 1 / 60 };
  const path: string[] = [], seen: Record<string, number> = {};
  const value = (v: string) => { // a path, or States.MathAdd($.x, n)
    const m = /^States\.MathAdd\((\$[\w.]+), (-?\d+)\)$/.exec(v);
    return m ? at(data, m[1]!) + Number(m[2]) : at(data, v);
  };
  const matches = (c: J) => c.StringEquals !== undefined ? at(data, c.Variable) === c.StringEquals : at(data, c.Variable) <= c.NumericLessThanEquals;
  for (let i = 0; i < 100 && !['Succeed', 'Fail'].includes(machine.States[name].Type); i++) {
    const s = machine.States[name];
    path.push(name);
    seen[name] = (seen[name] ?? 0) + 1;
    if (s.Type === 'Task') {
      const out = name === 'Plan' ? plan(60, 1 / 60) : stub(name, seen[name]);
      if (out === 'timeout' || out === 'fail') {
        const error = out === 'timeout' ? 'States.Timeout' : 'States.TaskFailed';
        const c = s.Catch.find((x: J) => x.ErrorEquals.includes(error));
        assert.ok(c, `${name} has no Catch for ${error}`);
        data = set(data, c.ResultPath, { Error: error });
        name = c.Next;
        continue;
      }
      data = set(data, s.ResultPath, out);
    }
    if (s.Type === 'Pass') data = Object.fromEntries(Object.entries(s.Parameters as Record<string, J>).map(([k, v]) => k.endsWith('.$') ? [k.slice(0, -2), value(v)] : [k, v]));
    name = s.Type !== 'Choice' ? s.Next : s.Choices.find(matches)?.Next ?? s.Default;
  }
  return { path, end: name };
}

test('no free van: red after the queue timeout, then offered the moment the dispatcher has a van (no polling)', () => {
  const { path, end } = walk((st) => (st === 'Queue' ? 'timeout' : st === 'Red' ? { result: 'OFFERED' } : { result: 'accepted' }));
  assert.deepEqual(path, ['Start', 'Plan', 'Queue', 'Red', 'Offered?', 'AwaitAccept', 'Reopened?', 'AwaitOutcome', 'OthersWaiting?']);
  assert.equal(end, 'Done');
});

test('never a van: red waits the whole outcome window once, then the case is left with the operator', () => {
  const { path, end } = walk((st) => (st === 'Queue' || st === 'Red' ? 'timeout' : {}));
  assert.deepEqual(path, ['Start', 'Plan', 'Queue', 'Red']);
  assert.equal(end, 'LeftWithOperator');
});

test('silent van: amber, reassigned, queued again, the next van accepts', () => {
  const { path, end } = walk((st, nth) =>
    st === 'Queue' ? { result: 'OFFERED' } : st === 'AwaitAccept' && nth === 1 ? 'timeout' : st === 'Remind' ? 'timeout' : st === 'Reassign' ? { code: 'OK' } : { result: 'accepted' });
  assert.deepEqual(path, ['Start', 'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Remind', 'Reassign', 'Reassigned?',
    'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Reopened?', 'AwaitOutcome', 'OthersWaiting?']);
  assert.equal(end, 'Done');
});

test('offer gone while waiting for the crew (spot open again): back to Plan and the queue, not AwaitOutcome → ALREADY_DONE', () => {
  const { path, end } = walk((st, nth) =>
    st === 'Queue' ? { result: 'OFFERED' } : st === 'AwaitAccept' && nth === 1 ? { result: 'NOT_OPEN' } : { result: 'accepted' });
  assert.deepEqual(path, ['Start', 'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Reopened?', 'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Reopened?', 'AwaitOutcome', 'OthersWaiting?']);
  assert.equal(end, 'Done');
});

test('outcome reopened the spot for people still without a bed: back to Plan and the queue, not Done', () => {
  const { path, end } = walk((st, nth) =>
    st === 'Queue' ? { result: 'OFFERED' } : st === 'AwaitOutcome' && nth === 1 ? { result: 'REOPENED' } : { result: 'accepted' });
  assert.deepEqual(path, ['Start', 'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Reopened?', 'AwaitOutcome', 'OthersWaiting?',
    'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Reopened?', 'AwaitOutcome', 'OthersWaiting?']);
  assert.equal(end, 'Done');
});

test('a step that throws (e.g. conflicts that never settle) sends the case back to Plan, at most 3 times, then fails visibly', () => {
  const once = walk((st, nth) => (st === 'AwaitAccept' && nth === 1 ? 'fail' : st === 'Queue' ? { result: 'OFFERED' } : { result: 'accepted' }));
  assert.deepEqual(once.path, ['Start', 'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'StepFailed', 'TryAgain?', 'Plan', 'Queue', 'Offered?', 'AwaitAccept', 'Reopened?', 'AwaitOutcome', 'OthersWaiting?']);
  assert.equal(once.end, 'Done');

  const always = walk((st) => (st === 'Queue' ? 'fail' : {}));
  assert.equal(always.path.filter((s) => s === 'Plan').length, 4, 'the first try + 3 more');
  assert.equal(always.end, 'GaveUp');
  // Every task but Plan (which only reads) has the catch.
  for (const [name, s] of Object.entries(asl().States)) {
    if (s.Type !== 'Task' || name === 'Plan') continue;
    assert.equal(s.Catch.find((c: J) => c.ErrorEquals.includes('States.TaskFailed'))?.Next, 'StepFailed', name);
  }
});

// ---- Integration (yashdev only)
const outputs = existsSync('amplify_outputs.json') ? JSON.parse(readFileSync('amplify_outputs.json', 'utf8')) : {};
const tables: Record<string, string> | undefined = outputs.custom?.tables;
const machine: string | undefined = outputs.custom?.caseLifecycleArn;
const skip = process.env.INTEGRATION !== '1' || !tables || !machine ? 'set INTEGRATION=1 and deploy the yashdev sandbox first' : false;
const raw = new DynamoDBClient({});
const db = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
const sfn = new SFNClient({});
const run = `SF-${Date.now()}`;
const seeded: [string, string][] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

after(async () => {
  if (skip) return;
  for (const [model, id] of seeded) await db.send(new DeleteCommand({ TableName: tables![model], Key: { id } }));
  const ev = await db.send(new ScanCommand({ TableName: tables!.Event, FilterExpression: 'begins_with(spotId, :p) OR begins_with(vanId, :p) OR begins_with(night, :p)', ExpressionAttributeValues: { ':p': run } }));
  for (const e of ev.Items ?? []) await db.send(new DeleteCommand({ TableName: tables!.Event, Key: { id: e.id } }));
});

test('live on yashdev: dispatcher offers + holds the bed → amber → reassign → red (no van) → van frees → offered → accept → outcome', { skip, timeout: 150_000 }, async () => {
  for (const name of [tables!.Spot, tables!.Van]) { // CLAUDE.md §7 B: sandbox only, never production
    const arn = (await raw.send(new DescribeTableCommand({ TableName: name }))).Table!.TableArn!;
    const tags = (await raw.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))).Tags ?? [];
    assert.ok(tags.some((t) => t.Key === 'amplify:deployment-type' && t.Value === 'sandbox'), `${name} is not a sandbox table`);
  }
  for (const [k, v] of Object.entries(tables!)) process.env[`${k.toUpperCase()}_TABLE`] = v;
  const m = await import('../mutations/handler');
  // Its own night, far (~15 km) from the real shelters: the dispatcher acts on every open spot and idle van, so the
  // test needs the sandbox to have no other open spots or idle vans (checked below), and its shelter is the nearest.
  const at = { lat: 28.72, lng: 77.1 }, t0 = new Date().toISOString();
  const spotId = `${run}-P`, vanA = `${run}-VA`, vanB = `${run}-VB`, shelterId = `${run}-S`;
  const others = await db.send(new ScanCommand({ TableName: tables!.Van, FilterExpression: '#s = :idle', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':idle': 'idle' } }));
  assert.equal(others.Count, 0, 'another idle van in the sandbox would take this test\'s case');
  const put = async (model: string, item: Record<string, unknown>) => {
    await db.send(new PutCommand({ TableName: tables![model], Item: item }));
    seeded.push([model, item.id as string]);
  };
  await put('Shelter', { id: shelterId, name: 'Ladder test shelter (synthetic)', ...at, capacity: 10, type: 'women', typeSource: 'name',
    lastNightOccupied: 0, occupancyDate: '2026-01-05', held: 0, checkedIn: 0, coordSource: 'manual', version: 0, createdAt: t0, updatedAt: t0 });
  const van = (id: string, dLat: number, status: string) => ({ id, lat: at.lat + dLat, lng: at.lng, seats: 6, onboard: 0, status, version: 0, createdAt: t0, updatedAt: t0 });
  await put('Van', van(vanA, 0.001, 'idle')); // the only free van: offered first, stays silent
  await put('Van', van(vanB, 0.003, 'blocked')); // freed later by "I'm available"
  // Last: inserting the open spot starts its execution (case-start) and the dispatcher, so the vans must exist.
  await put('Spot', { id: spotId, night: run, ...at, place: 'Ladder test (synthetic)', status: 'open', alert: 'none',
    groups: [{ category: 'woman', count: 1, elderly: false, reportIds: [], heldBeds: 0 }],
    reofferCount: 0, statusLine: 'Reported. Finding a van and a bed.', createdAt: t0, updatedAt: t0, lastReportAt: t0, version: 0, synthetic: true,
    risk: { total: 0, who: 0, cold: 0, wait: 0, extra: 0, injured: 0 } });
  const get = async (model: string, id: string) => (await db.send(new GetCommand({ TableName: tables![model], Key: { id }, ConsistentRead: true }))).Item!;
  const until = async (what: string, ok: () => Promise<boolean>, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (await ok()) return;
    assert.fail(`timed out waiting for ${what}`);
  };

  let executionArn: string | undefined;
  await until('case-start started the execution', async () => {
    const { executions } = await sfn.send(new ListExecutionsCommand({ stateMachineArn: machine, maxResults: 50 }));
    executionArn = executions?.find((x) => x.name!.startsWith(`${spotId}-`))?.executionArn;
    return executionArn !== undefined;
  });
  await until('dispatcher offers the only free van, A', async () => (await get('Spot', spotId)).vanId === vanA);
  let s = await get('Spot', spotId);
  assert.deepEqual(s.groups.map((g: { holdShelterId: string; heldBeds: number }) => [g.holdShelterId, g.heldBeds]), [[shelterId, 1]], 'bed held before any van moves');
  assert.equal((await get('Shelter', shelterId)).held, 1);
  assert.ok(s.risk.total > 0, 'the dispatcher re-scored the risk');
  await until('amber after ~3 s', async () => (await get('Spot', spotId)).alert === 'amber');
  await until('red: reassigned, and no van is free', async () => (await get('Spot', spotId)).alert === 'red_no_van', 40_000);
  s = await get('Spot', spotId);
  assert.equal(s.status, 'open');
  assert.equal(s.reofferCount, 1);
  assert.equal(s.groups[0].heldBeds, 1, 'the held bed stays with the person');
  assert.equal((await get('Van', vanA)).status, 'blocked', 'the silent van gets no new jobs');

  assert.equal((await m.vanAvailable(vanB)).code, 'OK'); // "I'm available" → the Van stream → dispatcher
  await until('offered to van B as soon as it is free', async () => (await get('Spot', spotId)).vanId === vanB);
  assert.equal((await get('Spot', spotId)).alert, 'none');
  await until('waiting for van B to accept', async () => typeof (await get('Spot', spotId)).taskToken === 'string');
  const acceptToken = (await get('Spot', spotId)).taskToken;
  assert.equal((await m.acceptOffer(spotId, vanB, false)).code, 'OK'); // resumes the token it re-reads after winning
  await until('execution waiting for the outcome (a new token)', async () => { const k = (await get('Spot', spotId)).taskToken; return typeof k === 'string' && k !== acceptToken; });
  assert.equal((await m.recordOutcome(spotId, 'not_found')).code, 'OK');
  assert.equal((await get('Shelter', shelterId)).held, 0, 'not found: the held bed is released');
  await until('execution SUCCEEDED', async () => (await sfn.send(new DescribeExecutionCommand({ executionArn }))).status === 'SUCCEEDED');

  const ev = await db.send(new ScanCommand({ TableName: tables!.Event, FilterExpression: 'spotId = :s', ExpressionAttributeValues: { ':s': spotId }, ConsistentRead: true }));
  const kinds = (ev.Items ?? []).sort((a, b) => a.t.localeCompare(b.t)).map((e) => `${e.kind}:${e.service}`);
  assert.deepEqual(kinds, [
    'offered:Lambda: dispatcher (/core)', 'amber:Step Functions: escalation', 'reassigned:Step Functions: escalation',
    'red_no_van:Step Functions: escalation', 'offered:Lambda: dispatcher (/core)', 'accepted:DynamoDB conditional write',
    'outcome_not_found:DynamoDB conditional write',
  ]);
  assert.ok((ev.Items ?? []).every((e) => e.night === run), 'events take the spot\'s night');
});
