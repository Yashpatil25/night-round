import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { AttributeValue, DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { currentRun, timeScaleFor, type ReplayRun } from '../replay/run';

// A case opens → its lifecycle starts. The stream filter (backend.ts) only lets through INSERTs with status `open`,
// so this runs for submitReport, startReplay or any other writer, and the lifecycle's first step makes the offer.
const sfn = new SFNClient({});

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** Execution name and input for a new spot. The name is unique per stream record (spot id + eventID), so a retry of the
 *  same record can't start a second execution, while a replayed night that re-inserts the same spot ids still can. */
// §6.5 TIME_SCALE: the Live replay's own scale for its night's spots; 1 for real ones (timeScaleFor).
export function executionFor(img: Record<string, AttributeValue>, eventID: string, run?: ReplayRun) {
  const spotId = img.id.S!;
  const name = `${spotId}-${eventID}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(-80); // allowed chars, max 80
  return { name, input: JSON.stringify({ spotId, timeScale: timeScaleFor(run, { night: img.night?.S ?? '', synthetic: img.synthetic?.BOOL }) }) };
}

/** Every record is tried; only the ones that failed are reported (reportBatchItemFailures), so one bad record can't
 *  hold back or drop the other new cases in its batch. A retry may repeat a start: the execution name makes that a no-op. */
export const handler = async (e: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
  const batchItemFailures: DynamoDBBatchResponse['batchItemFailures'] = [];
  const run = await currentRun(db, process.env.COUNTER_TABLE!);
  for (const r of e.Records) {
    const img = r.dynamodb?.NewImage as Record<string, AttributeValue> | undefined;
    if (!img) continue;
    try {
      await sfn.send(new StartExecutionCommand({ stateMachineArn: process.env.CASE_LIFECYCLE_ARN, ...executionFor(img, r.eventID!, run) }));
    } catch (err) {
      if (err instanceof ExecutionAlreadyExists) continue;
      console.error('start failed', img.id?.S, err);
      batchItemFailures.push({ itemIdentifier: r.dynamodb!.SequenceNumber! }); // streams identify records by sequence number
    }
  }
  return { batchItemFailures };
};
