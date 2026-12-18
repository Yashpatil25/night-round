import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { sweep } from './integration-sweep';

test('sweep: deletes every prefixed row in Spot/Van/Shelter and their events, across scan pages', async () => {
  const deleted: string[] = [];
  const scans: { table: string; filter: string; prefix: string }[] = [];
  const db = {
    async send(cmd: { constructor: { name: string }; input: Record<string, any> }) {
      const i = cmd.input;
      if (cmd.constructor.name === 'DeleteCommand') return void deleted.push(`${i.TableName}/${i.Key.id}`);
      scans.push({ table: i.TableName, filter: i.FilterExpression, prefix: i.ExpressionAttributeValues[':p'] });
      if (i.TableName === 'shelter' && !i.ExclusiveStartKey) return { Items: [{ id: 'SF-1-S' }], LastEvaluatedKey: { id: 'SF-1-S' } };
      if (i.TableName === 'shelter') return { Items: [{ id: 'SF-2-S' }] }; // second page
      if (i.TableName === 'event') return { Items: [{ id: 'e1' }] };
      return { Items: [] };
    },
  } as unknown as DynamoDBDocumentClient;
  const n = await sweep(db, { Spot: 'spot', Van: 'van', Shelter: 'shelter', Event: 'event' }, 'SF-');
  assert.equal(n, 3);
  assert.deepEqual(deleted, ['shelter/SF-1-S', 'shelter/SF-2-S', 'event/e1']);
  assert.ok(scans.every((s) => s.prefix === 'SF-'));
  assert.match(scans.find((s) => s.table === 'event')!.filter, /spotId.*vanId.*night/);
});
