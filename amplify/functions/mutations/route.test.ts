import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LocationClient } from '@aws-sdk/client-location';
import { getRoute, routeKey } from './handler';

// Rows by id (the tables' names come from env vars, unset here). Spots near Jama Masjid; NS113 is the held bed.
const rows: Record<string, Record<string, unknown>> = {
  'van-A': { id: 'van-A', lat: 28.6675, lng: 77.2289 },
  NS113: { id: 'NS113', lat: 28.6498, lng: 77.2337 },
};
const spot = (id: string, extra: Record<string, unknown> = {}) => (rows[id] = { id, lat: 28.6507, lng: 77.2334, vanId: 'van-A', groups: [{ count: 1, holdShelterId: 'NS113', heldBeds: 1 }], ...extra });
const LEGS = { Legs: [{ Geometry: { LineString: [[77.2289, 28.6675], [77.2310, 28.6600]] } }, { Geometry: { LineString: [[77.2310, 28.6600], [77.2337, 28.6498]] } }],
  Summary: { Distance: 2.431, DurationSeconds: 465 } };

async function withMocks<T>(o: { capFull?: boolean; geoFails?: boolean }, fn: (calls: { geo: Record<string, unknown>[]; slots: number }) => Promise<T>) {
  const calls = { geo: [] as Record<string, unknown>[], slots: 0 };
  const dbSend = DynamoDBDocumentClient.prototype.send;
  const geoSend = LocationClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (cmd: { input: { Key: { id?: string; key?: string }; UpdateExpression?: string } }) => {
    if (cmd.input.UpdateExpression) { // the daily route slot
      assert.match(cmd.input.Key.key!, /^cap#route#\d{4}-\d{2}-\d{2}$/);
      if (o.capFull) throw Object.assign(new Error('full'), { name: 'ConditionalCheckFailedException' });
      calls.slots++;
      return {};
    }
    return { Item: rows[cmd.input.Key.id!] };
  }) as never;
  LocationClient.prototype.send = (async (cmd: { input: Record<string, unknown> }) => {
    calls.geo.push(cmd.input);
    if (o.geoFails) throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
    return LEGS;
  }) as never;
  try { return await fn(calls); } finally {
    DynamoDBDocumentClient.prototype.send = dbSend;
    LocationClient.prototype.send = geoSend;
  }
}

test('getRoute: one Location call van → spot → shelter (lng/lat in, lat/lng out), then the cache; one daily slot per real call', async () => {
  spot('n:spot-1');
  await withMocks({}, async (calls) => {
    const r = await getRoute('n:spot-1');
    assert.deepEqual({ ok: r.ok, code: r.code, source: r.source, km: r.distanceKm, min: r.durationMin, van: r.vanId, shelter: r.shelterId, cached: r.cached },
      { ok: true, code: 'OK', source: 'location', km: 2.4, min: 8, van: 'van-A', shelter: 'NS113', cached: false });
    assert.deepEqual(JSON.parse(r.path!), [[28.6675, 77.2289], [28.66, 77.231], [28.66, 77.231], [28.6498, 77.2337]]);
    assert.deepEqual(calls.geo[0], { CalculatorName: undefined, TravelMode: 'Car', DistanceUnit: 'Kilometers', DeparturePosition: [77.2289, 28.6675],
      WaypointPositions: [[77.2334, 28.6507]], DestinationPosition: [77.2337, 28.6498], IncludeLegGeometry: true });
    const again = await getRoute('n:spot-1');
    assert.equal(again.cached, true);
    assert.equal(calls.geo.length, 1); // the repeat click cost nothing
    assert.equal(calls.slots, 1);
  });
});

test('getRoute: past 200 a day, or when Location fails, the desk gets a straight-line sketch and says why', async () => {
  spot('n:spot-2');
  await withMocks({ capFull: true }, async (calls) => {
    const r = await getRoute('n:spot-2');
    assert.deepEqual([r.ok, r.code, r.source], [true, 'DAILY_LIMIT', 'straight-line']);
    assert.equal(calls.geo.length, 0); // no Location call once the cap is reached
    assert.deepEqual(JSON.parse(r.path!), [[28.6675, 77.2289], [28.6507, 77.2334], [28.6498, 77.2337]]);
    assert.ok(r.distanceKm! > 1.8 && r.distanceKm! < 3, String(r.distanceKm)); // ~1.9 km straight × 1.4 detour
  });
  spot('n:spot-3');
  await withMocks({ geoFails: true }, async () => {
    const r = await getRoute('n:spot-3');
    assert.deepEqual([r.ok, r.code, r.source], [true, 'ROUTE_FAILED', 'straight-line']);
  });
});

test('getRoute: no van or no held bed → NO_ROUTE, before any slot or Location call', async () => {
  spot('n:spot-4', { vanId: undefined });
  spot('n:spot-5', { groups: [{ count: 2 }] });
  await withMocks({}, async (calls) => {
    assert.equal((await getRoute('n:spot-4')).code, 'NO_ROUTE');
    assert.equal((await getRoute('n:spot-5')).code, 'NO_ROUTE');
    assert.equal((await getRoute('n:missing')).code, 'NOT_FOUND');
    assert.deepEqual([calls.slots, calls.geo.length], [0, 0]);
  });
});

test('routeKey: the same van position to ~100 m is the same route', () => {
  assert.equal(routeKey({ lat: 28.66710, lng: 77.22891 }, 's', 'NS1'), routeKey({ lat: 28.66740, lng: 77.22860 }, 's', 'NS1'));
  assert.notEqual(routeKey({ lat: 28.6675, lng: 77.2289 }, 's', 'NS1'), routeKey({ lat: 28.6695, lng: 77.2289 }, 's', 'NS1'));
});
