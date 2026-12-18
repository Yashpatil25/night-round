import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { AttributeValue, DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';

// A case opens → its lifecycle starts. The stream filter (backend.ts) only lets through INSERTs with status `open`,
// so this runs for submitReport, startReplay or any other writer, and the lifecycle's first step makes the offer.
const sfn = new SFNClient({});

// §6.5: TIME_SCALE is 1 in real use and 1/60 in Live replay; replay spots are the synthetic ones.
// shortcut: the scale comes from the synthetic flag; once startReplay sets its own time scale, pass that instead.
export const REPLAY_TIME_SCALE = 1 / 60;

/** Execution name and input for a new spot. The name is unique per stream record (spot id + eventID), so a retry of the
 *  same record can't start a second execution, while a replayed night that re-inserts the same spot ids still can. */
export function executionFor(img: Record<string, AttributeValue>, eventID: string) {
  const spotId = img.id.S!;
  const name = `${spotId}-${eventID}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(-80); // allowed chars, max 80
  return { name, input: JSON.stringify({ spotId, timeScale: img.synthetic?.BOOL ? REPLAY_TIME_SCALE : 1 }) };
}

/** Every record is tried; only the ones that failed are reported (reportBatchItemFailures), so one bad record can't
 *  hold back or drop the other new cases in its batch. A retry may repeat a start: the execution name makes that a no-op. */
export const handler = async (e: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
  const batchItemFailures: DynamoDBBatchResponse['batchItemFailures'] = [];
  for (const r of e.Records) {
    const img = r.dynamodb?.NewImage as Record<string, AttributeValue> | undefined;
    if (!img) continue;
    try {
      await sfn.send(new StartExecutionCommand({ stateMachineArn: process.env.CASE_LIFECYCLE_ARN, ...executionFor(img, r.eventID!) }));
    } catch (err) {
      if (err instanceof ExecutionAlreadyExists) continue;
      console.error('start failed', img.id?.S, err);
      batchItemFailures.push({ itemIdentifier: r.dynamodb!.SequenceNumber! }); // streams identify records by sequence number
    }
  }
  return { batchItemFailures };
};
