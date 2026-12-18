import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schema } from '../../data/resource';
import { handler, isPublicCaller, receipt, reporterStatus, reportWrites, toReport } from './handler';

const now = new Date('2026-12-18T18:10:00.000Z'); // 23:40 IST
const ok = { lat: 28.6507, lng: 77.2334, place: '  Jama Masjid gate 1 ', category: 'woman', count: 1,
  flags: { elderly: false, injured: false, intoxicated: false, noBlanket: true }, note: 'akeli aurat' };

test('toReport keeps the reporter-confirmed fields exactly and sets only the server fields', () => {
  const r = toReport(ok, now, 'r1', 'tok');
  assert.deepEqual(r, { id: 'r1', night: '2026-12-18', t: '2026-12-18T18:10:00.000Z', lat: 28.6507, lng: 77.2334, place: 'Jama Masjid gate 1',
    category: 'woman', count: 1, flags: ok.flags, note: 'akeli aurat', statusToken: 'tok', synthetic: false });
  // the note says "aurat" but the reporter confirmed "man": the server never re-runs the keyword fill
  assert.equal(toReport({ ...ok, category: 'man' }, now, 'r2', 't').category, 'man');
  // after midnight IST the report still belongs to the evening before
  assert.equal(toReport(ok, new Date('2026-12-18T21:00:00.000Z'), 'r3', 't').night, '2026-12-18');
  // extra fields a client sends (synthetic, t, night) are ignored
  const forged = toReport({ ...ok, synthetic: true, t: '2020-01-01T00:00:00Z', night: 'x', statusToken: 'mine' }, now, 'r4', 'tok');
  assert.equal(forged.synthetic, false);
  assert.equal(forged.t, now.toISOString());
  assert.equal(forged.statusToken, 'tok');
});

test('toReport rejects bad input with a BAD_REPORT message', () => {
  const bad: Record<string, unknown>[] = [
    { ...ok, lat: 19.07 }, { ...ok, lng: Number.NaN }, { ...ok, lat: '28.65' },
    { ...ok, place: '   ' }, { ...ok, place: 'x'.repeat(121) },
    { ...ok, category: 'elderly' }, { ...ok, count: 0 }, { ...ok, count: 21 }, { ...ok, count: 1.5 },
    { ...ok, flags: { ...ok.flags, injured: 'yes' } }, { ...ok, flags: undefined }, { ...ok, note: 'x'.repeat(501) },
  ];
  for (const a of bad) assert.throws(() => toReport(a, now, 'r', 't'), /^Error: BAD_REPORT: |BAD_REPORT: /, JSON.stringify(a));
  assert.equal(toReport({ ...ok, note: '  ' }, now, 'r', 't').note, undefined);
});

const used = (expr: string) => new Set(expr.match(/:\w+/g));
test('reportWrites: a new spot only if its id is free, a merged spot only if unchanged; every :value is used', () => {
  const report = toReport(ok, now, 'r1', 'tok');
  const event = { id: 'e1' };
  const spot = { id: '2026-12-18:spot-1', groups: [], lastReportAt: report.t, version: 1 };
  const [put, rep] = reportWrites({ spot, report, event, t: report.t });
  assert.equal(put.Put?.ConditionExpression, 'attribute_not_exists(id)');
  assert.equal((rep.Put?.Item as Record<string, unknown>).spotId, spot.id);

  const [upd] = reportWrites({ before: { ...spot, version: 4 }, spot: { ...spot, version: 5 }, report, event, t: report.t });
  const u = upd.Update!;
  assert.equal(u.ConditionExpression, 'version = :v');
  const values = u.ExpressionAttributeValues as Record<string, unknown>;
  assert.equal(values[':v'], 4);
  assert.deepEqual(new Set(Object.keys(values)), new Set([...used(u.UpdateExpression!), ...used(u.ConditionExpression!)]));
});

test('reporterStatus gives the line, done and time only', () => {
  const spot = { id: 's', place: 'Jama Masjid', groups: [{}], vanId: 'van-A', statusLine: "She's inside.", status: 'inside', updatedAt: 'T2', createdAt: 'T1' };
  assert.deepEqual(reporterStatus(spot), { statusLine: "She's inside.", done: true, updatedAt: 'T2' });
  assert.equal(reporterStatus({ ...spot, status: 'assigned' }).done, false);
});

test('isPublicCaller: only a Cognito user (with a sub) is not capped; API key and IAM are', () => {
  assert.equal(isPublicCaller(null), true);
  assert.equal(isPublicCaller(undefined), true);
  assert.equal(isPublicCaller({ userArn: 'arn:aws:sts::1:assumed-role/r/s' }), true);
  assert.equal(isPublicCaller({ sub: 'abc', claims: {} } as never), false);
});

test('the public API key can never read a spot: no API-key operation returns a type that reaches spot, van, event or report fields', () => {
  const sdl = schema.transform().schema;
  const types = new Map<string, string[]>(); // type → the named types its fields use
  for (const [, name, body] of sdl.matchAll(/(?:type|input) (\w+)[^{]*\{([^}]*)\}/g)) {
    types.set(name!, [...body!.matchAll(/:\s*\[?(\w+)/g)].map((m) => m[1]!));
  }
  const publicOps = sdl.split('\n').filter((l) => /provider: apiKey/.test(l)).map((l) => /^\s*(\w+)\([^)]*\)\s*:\s*\[?(\w+)/.exec(l)).filter(Boolean);
  const names = publicOps.map((m) => m![1]);
  for (const op of ['submitReport', 'getStatus', 'simulateNight', 'compareNights']) assert.ok(names.includes(op), `${op} should be public`);
  const seen = new Set<string>();
  const walk = (t: string) => { if (seen.has(t)) return; seen.add(t); for (const u of types.get(t) ?? []) walk(u); };
  for (const m of publicOps) walk(m![2]!);
  for (const secret of ['Change', 'SpotRow', 'Spot', 'Group', 'Risk', 'VanRow', 'EventRow', 'Report']) assert.ok(!seen.has(secret), `public API reaches ${secret}`);
  const fields = /type ReportReceipt[^{]*\{([^}]*)\}/.exec(sdl)![1]!.split('\n').map((l) => l.trim().split(':')[0]).filter(Boolean);
  assert.deepEqual(fields.sort(), ['code', 'ok', 'statusLine', 'statusToken']);
});

test('receipt: statusToken and statusLine only', () => {
  assert.deepEqual(Object.keys(receipt('tok', 'Reported. Finding a van and a bed.')).sort(), ['code', 'ok', 'statusLine', 'statusToken']);
});

test('reportChange is for the backend only', async () => {
  await assert.rejects(handler({ fieldName: 'reportChange', arguments: { spotId: 's' }, identity: null }), /backend only/);
});
