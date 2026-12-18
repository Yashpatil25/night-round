// Unit tests for the case lifecycle, plus one end-to-end ladder run on the yashdev sandbox (INTEGRATION=1):
// a real Step Functions execution at timeScale 1/60 (~12 state transitions of the 4,000 free a month).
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
import { caseLifecycleChain, RED_TRIES } from './machine';
import { pickVan } from '../mutations/pick-van';
import { CHANGE, plan } from './handler';

test('plan: the §4.4 ladder in seconds, scaled by timeScale, never under 1 s', () => {
  assert.deepEqual(plan(60, 1), { offer: 180, remind: 120, redRetry: 120, outcome: 21600 });
  assert.deepEqual(plan(49, 1), { offer: 180, remind: 420, redRetry: 120, outcome: 21600 }, 'below 50: reassigned at 10 min');
  assert.deepEqual(plan(50, 1 / 60), { offer: 3, remind: 2, redRetry: 2, outcome: 360 });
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

test('pickVan: nearest idle van with enough free seats; else the nearest idle; never a blocked or busy van', () => {
  const spot = { lat: 28.65, lng: 77.23, groups: [{ category: 'family', count: 4 }] };
  const v = (id: string, km: number, status = 'idle', seats = 6, onboard = 0) => ({ id, lat: 28.65 + km / 111, lng: 77.23, status, seats, onboard });
  assert.equal(pickVan(spot, [v('far', 3), v('near', 1)])?.id, 'near');
  assert.equal(pickVan(spot, [v('near-full', 1, 'idle', 6, 3), v('far-room', 3)])?.id, 'far-room', 'enough seats beats distance');
  assert.equal(pickVan(spot, [v('a', 1, 'idle', 6, 4), v('b', 2, 'idle', 6, 5)])?.id, 'a', 'none has room: the nearest');
  assert.equal(pickVan(spot, [v('x', 1, 'blocked'), v('y', 1, 'offered'), v('z', 1, 'toShelter')]), undefined);
});

test('red path: no free van → red, retried every redRetry, then left with the operator (the real ASL, Offer stubbed to NO_VAN)', () => {
  const stack = new Stack();
  const chain = caseLifecycleChain(stack, LambdaFn.fromFunctionArn(stack, 'Fn', 'arn:aws:lambda:ap-southeast-2:123456789012:function:x'));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type J = any;
  const asl = new StateGraph(chain.startState, 'test').toGraphJson() as { StartAt: string; States: Record<string, J> };
  const at = (o: J, p: string) => p.slice(2).split('.').reduce((x, k) => x?.[k], o); // JSONPath '$.a.b' only
  const stub: Record<string, unknown> = { Plan: plan(60, 1 / 60), Offer: { result: 'NO_VAN' } };
  // A walker for just the ASL this path uses: Task (ResultPath), Pass (Parameters, States.MathAdd), Choice, Wait, Succeed.
  let name = asl.StartAt, data: J = { spotId: 'S', timeScale: 1 / 60 };
  const path: string[] = [];
  for (let i = 0; i < 100 && asl.States[name].Type !== 'Succeed'; i++) {
    const s = asl.States[name];
    path.push(name);
    if (s.Type === 'Task') data = { ...data, [s.ResultPath.slice(2)]: stub[name] };
    if (s.Type === 'Pass') data = Object.fromEntries(Object.entries(s.Parameters as Record<string, string>).map(([k, v]) => {
      if (!k.endsWith('.$')) return [k, v];
      const add = v.match(/^States\.MathAdd\((\$[^,]+), *(-?\d+)\)$/);
      return [k.slice(0, -2), add ? at(data, add[1]) + Number(add[2]) : at(data, v)];
    }));
    name = s.Type !== 'Choice' ? s.Next : s.Choices.find((c: J) => 'StringEquals' in c
      ? at(data, c.Variable) === c.StringEquals : at(data, c.Variable) >= c.NumericGreaterThanEquals)?.Next ?? s.Default;
  }
  assert.equal(name, 'LeftWithOperator');
  assert.equal(path.filter((n) => n === 'Offer').length, RED_TRIES, 'one offer attempt per red try');
  assert.equal(path.filter((n) => n === 'RedRetryWait').length, RED_TRIES - 1);
  assert.equal(data.redTries, RED_TRIES);
  assert.equal(asl.States.RedRetryWait.SecondsPath, '$.t.redRetry', 'retry wait comes from plan, already × timeScale');
  assert.ok(!path.includes('Remind') && !path.includes('Reassign'), 'no van was offered, so nothing to escalate');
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
  const ev = await db.send(new ScanCommand({ TableName: tables!.Event, FilterExpression: 'begins_with(spotId, :p) OR begins_with(vanId, :p)', ExpressionAttributeValues: { ':p': run } }));
  for (const e of ev.Items ?? []) await db.send(new DeleteCommand({ TableName: tables!.Event, Key: { id: e.id } }));
});

test('ladder on yashdev: offer → amber → reassign (van blocked, bed kept) → next van accepts → outcome closes the execution', { skip, timeout: 120_000 }, async () => {
  for (const name of [tables!.Spot, tables!.Van]) { // CLAUDE.md §7 B: sandbox only, never production
    const arn = (await raw.send(new DescribeTableCommand({ TableName: name }))).Table!.TableArn!;
    const tags = (await raw.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))).Tags ?? [];
    assert.ok(tags.some((t) => t.Key === 'amplify:deployment-type' && t.Value === 'sandbox'), `${name} is not a sandbox table`);
  }
  for (const [k, v] of Object.entries(tables!)) process.env[`${k.toUpperCase()}_TABLE`] = v;
  const m = await import('../mutations/handler');
  // Far from the concurrency tests' vans (~15 km), so the nearest idle vans are ours.
  const at = { lat: 28.72, lng: 77.1 }, t0 = new Date().toISOString();
  const spotId = `${run}-P`, vanA = `${run}-VA`, vanB = `${run}-VB`;
  const shelterId = `${run}-S`; // own shelter holding this spot's bed, so the outcome can release it
  const group = { category: 'woman', count: 1, elderly: false, reportIds: [], holdShelterId: shelterId, heldBeds: 1 };
  const put = async (model: string, item: Record<string, unknown>) => {
    await db.send(new PutCommand({ TableName: tables![model], Item: item }));
    seeded.push([model, item.id as string]);
  };
  await put('Shelter', { id: shelterId, name: 'Ladder test shelter (synthetic)', ...at, capacity: 10, type: 'women', typeSource: 'name',
    lastNightOccupied: 0, occupancyDate: '2026-01-05', held: 1, checkedIn: 0, coordSource: 'manual', version: 0, createdAt: t0, updatedAt: t0 });
  const van = (id: string, dLat: number) => ({ id, lat: at.lat + dLat, lng: at.lng, seats: 6, onboard: 0, status: 'idle', version: 0, createdAt: t0, updatedAt: t0 });
  await put('Van', van(vanA, 0.001)); // nearest: offered first, stays silent
  await put('Van', van(vanB, 0.003));
  // Last: inserting the open spot starts its execution right away (case-start), so the vans must already exist.
  await put('Spot', { id: spotId, night: '2026-01-06', ...at, place: 'Ladder test (synthetic)', groups: [group], status: 'open', alert: 'none',
    reofferCount: 0, statusLine: 'Reported. Finding a van and a bed.', createdAt: t0, updatedAt: t0, lastReportAt: t0, version: 0, synthetic: true,
    risk: { total: 60, who: 25, cold: 20, wait: 10, extra: 0, injured: 0 } });
  const get = async (model: string, id: string) => (await db.send(new GetCommand({ TableName: tables![model], Key: { id }, ConsistentRead: true }))).Item!;
  const until = async (what: string, ok: () => Promise<boolean>, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (await ok()) return;
    assert.fail(`timed out waiting for ${what}`);
  };

  // No manual start: inserting the open spot (above) starts its execution through the Spot stream (case-start).
  let executionArn: string | undefined;
  await until('case-start started the execution', async () => {
    const { executions } = await sfn.send(new ListExecutionsCommand({ stateMachineArn: machine, maxResults: 50 }));
    executionArn = executions?.find((x) => x.name!.startsWith(`${spotId}-`))?.executionArn;
    return executionArn !== undefined;
  });
  await until('offer to the nearest van A', async () => (await get('Spot', spotId)).vanId === vanA);
  await until('amber after ~3 s', async () => (await get('Spot', spotId)).alert === 'amber');
  await until('reassigned to van B after ~2 s more (risk ≥ 50)', async () => (await get('Spot', spotId)).vanId === vanB);
  const s = await get('Spot', spotId);
  assert.equal(s.reofferCount, 1);
  assert.deepEqual(s.groups, [group], 'the held bed stays with the person');
  assert.equal((await get('Van', vanA)).status, 'blocked', 'the silent van gets no new jobs');

  assert.equal((await m.acceptOffer(spotId, vanB, false)).code, 'OK');
  await until('execution waiting for the outcome', async () => (await get('Spot', spotId)).taskToken !== undefined);
  assert.equal((await m.recordOutcome(spotId, 'not_found')).code, 'OK');
  assert.equal((await get('Shelter', shelterId)).held, 0, 'not found: the held bed is released');
  await until('execution SUCCEEDED', async () => (await sfn.send(new DescribeExecutionCommand({ executionArn }))).status === 'SUCCEEDED');

  const ev = await db.send(new ScanCommand({ TableName: tables!.Event, FilterExpression: 'spotId = :s', ExpressionAttributeValues: { ':s': spotId }, ConsistentRead: true }));
  const kinds = (ev.Items ?? []).sort((a, b) => a.t.localeCompare(b.t)).map((e) => `${e.kind}:${e.service}`);
  assert.deepEqual(kinds, [
    'offered:Step Functions: offer', 'amber:Step Functions: escalation', 'reassigned:Step Functions: escalation',
    'offered:Step Functions: offer', 'accepted:DynamoDB conditional write', 'outcome_not_found:DynamoDB conditional write',
  ]);
  assert.ok((ev.Items ?? []).every((e) => e.night === '2026-01-06'), 'events take the spot\'s night');
});
