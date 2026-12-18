// Loads data/shelters.json into the Shelter table named in an amplify_outputs.json. Dry run by default; --apply writes.
// Usage: npx tsx amplify/scripts/seed-shelters.ts <path/to/amplify_outputs.json> [--apply]
//   yashdev:    the repo's amplify_outputs.json (from `npx ampx sandbox`)
//   production: npx ampx generate outputs --app-id d83elra2iwnpt --branch main --out-dir <dir outside the repo>
// Insert-only (attribute_not_exists): never resets held/checkedIn/version on a shelter already in use.
import { readFileSync } from 'node:fs';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const [outputsPath, flag] = process.argv.slice(2);
if (!outputsPath) throw new Error('Pass the path to the target stack\'s amplify_outputs.json.');
const table: string | undefined = JSON.parse(readFileSync(outputsPath, 'utf8')).custom?.tables?.Shelter;
if (!table) throw new Error(`${outputsPath} has no custom.tables.Shelter`);
const apply = flag === '--apply';

const FIELDS = ['id', 'name', 'lat', 'lng', 'capacity', 'type', 'typeSource', 'lastNightOccupied', 'occupancyDate', 'coordSource'];
const shelters: Record<string, unknown>[] = JSON.parse(readFileSync('data/shelters.json', 'utf8'));
for (const s of shelters) {
  const missing = FIELDS.filter((f) => s[f] === undefined || s[f] === null);
  if (missing.length) throw new Error(`${s.id ?? '?'}: missing ${missing.join(', ')}`);
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const now = new Date().toISOString();
let written = 0, skipped = 0;
console.log(`Target: ${table}`);
for (const s of shelters) {
  // Tonight's counters always start at 0; createdAt/updatedAt/__typename are required by AppSync's list query.
  const item = { ...s, held: 0, checkedIn: 0, version: 0, createdAt: now, updatedAt: now, __typename: 'Shelter' };
  if (!apply) { console.log('would put', s.id, s.type, `cap ${s.capacity}`); continue; }
  try {
    await db.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(id)' }));
    written++;
  } catch (e) {
    if (!(e instanceof ConditionalCheckFailedException)) throw e;
    skipped++;
  }
}
console.log(apply ? `${written} written, ${skipped} already there (left unchanged)` : `${shelters.length} shelters valid; dry run, nothing written. Add --apply to write.`);
