import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExecutionAlreadyExists, SFNClient, type StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SYNTHETIC_TIME_SCALE, type ReplayRun } from '../replay/run';
import { executionFor, handler } from './handler';

test('executionFor: valid unique name per stream record; the replay run\'s spots at its scale, other synthetic ones at 1/60, real ones at 1', () => {
  const img = (synthetic: boolean) => ({ id: { S: '2026-01-06:spot-12' }, synthetic: { BOOL: synthetic } });
  const a = executionFor(img(true), 'c4ca4238a0b923820dcc509a6f75849b');
  assert.match(a.name, /^[A-Za-z0-9_-]{1,80}$/, 'Step Functions rejects ":" and names over 80 chars');
  assert.equal(a.name, '2026-01-06_spot-12-c4ca4238a0b923820dcc509a6f75849b');
  assert.deepEqual(JSON.parse(a.input), { spotId: '2026-01-06:spot-12', timeScale: SYNTHETIC_TIME_SCALE });
  const run = { night: 'replay-2026-01-06-s7-3', timeScale: 1 / 120 } as ReplayRun;
  const replaySpot = { id: { S: 'replay-2026-01-06-s7-3:spot-1' }, night: { S: 'replay-2026-01-06-s7-3' }, synthetic: { BOOL: true } };
  assert.equal(JSON.parse(executionFor(replaySpot, 'e', run).input).timeScale, 1 / 120);
  assert.equal(JSON.parse(executionFor(img(true), 'e', run).input).timeScale, SYNTHETIC_TIME_SCALE, 'not the run\'s night');
  assert.equal(JSON.parse(executionFor({ ...replaySpot, synthetic: { BOOL: false } }, 'e').input).timeScale, 1, 'no run: a real spot runs at 1');
  assert.equal(JSON.parse(executionFor(img(false), 'x').input).timeScale, 1);
  assert.equal(executionFor(img(true), 'e1').name === executionFor(img(true), 'e2').name, false, 're-inserted spot, new record: new run');
  assert.ok(executionFor({ id: { S: 'x'.repeat(200) } }, 'e').name.length <= 80);
});

test('one bad record in a batch: the others still start, and only the bad one is reported for retry', async () => {
  const rec = (id: string, seq: string) => ({ eventID: `e-${id}`, dynamodb: { SequenceNumber: seq, NewImage: { id: { S: id }, synthetic: { BOOL: true } } } });
  const started: string[] = [];
  const send = SFNClient.prototype.send, dbSend = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async () => ({})) as never; // no replay running
  SFNClient.prototype.send = (async (cmd: StartExecutionCommand) => {
    const id = JSON.parse(cmd.input.input!).spotId;
    started.push(id);
    if (id === 'bad') throw new Error('throttled');
    if (id === 'again') throw new ExecutionAlreadyExists({ message: 'exists', $metadata: {} });
    return {};
  }) as never;
  try {
    const r = await handler({ Records: [rec('a', '100'), rec('bad', '200'), rec('again', '300'), rec('b', '400')] } as unknown as DynamoDBStreamEvent);
    assert.deepEqual(started, ['a', 'bad', 'again', 'b'], 'every record is tried, the ones after the bad one too');
    assert.deepEqual(r, { batchItemFailures: [{ itemIdentifier: '200' }] }, 'a repeated start is not a failure');
  } finally {
    SFNClient.prototype.send = send;
    DynamoDBDocumentClient.prototype.send = dbSend;
  }
});
