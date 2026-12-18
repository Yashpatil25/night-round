import { DeleteCommand, ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Integration tests only (sandbox tables): delete every row whose id starts with `prefix` (Spot, Van, Shelter) and every
 * event about them (spotId, vanId or night with that prefix). Run with the test's own run id when it ends, and with the
 * file's common prefix when it starts, so rows a killed run left behind (a stray test shelter changes the replay cache
 * key and shows on /replay) are gone before the next run.
 */
export async function sweep(db: DynamoDBDocumentClient, tables: Record<string, string>, prefix: string): Promise<number> {
  let n = 0;
  const del = async (table: string, filter: string) => {
    let start: Record<string, unknown> | undefined;
    do {
      const r = await db.send(new ScanCommand({ TableName: table, FilterExpression: filter, ExpressionAttributeValues: { ':p': prefix },
        ProjectionExpression: 'id', ExclusiveStartKey: start, ConsistentRead: true }));
      for (const it of r.Items ?? []) await db.send(new DeleteCommand({ TableName: table, Key: { id: it.id } })), n++;
      start = r.LastEvaluatedKey;
    } while (start);
  };
  for (const model of ['Spot', 'Van', 'Shelter']) await del(tables[model]!, 'begins_with(id, :p)');
  await del(tables.Event!, 'begins_with(spotId, :p) OR begins_with(vanId, :p) OR begins_with(night, :p)');
  return n;
}
