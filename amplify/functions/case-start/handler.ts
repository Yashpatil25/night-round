import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { AttributeValue, DynamoDBStreamEvent } from 'aws-lambda';

// A case opens → its lifecycle starts. The stream filter (backend.ts) only lets through INSERTs with status `open`,
// so this runs for submitReport, startReplay or any other writer, and the lifecycle's first step makes the offer.
const sfn = new SFNClient({});

// §6.5: TIME_SCALE is 1 in real use and 1/60 in Live replay; replay spots are the synthetic ones.
export const REPLAY_TIME_SCALE = 1 / 60;

/** Execution name and input for a new spot. The name is unique per stream record (spot id + eventID), so a retry of the
 *  same record can't start a second execution, while a replayed night that re-inserts the same spot ids still can. */
export function executionFor(img: Record<string, AttributeValue>, eventID: string) {
  const spotId = img.id.S!;
  const name = `${spotId}-${eventID}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(-80); // allowed chars, max 80
  return { name, input: JSON.stringify({ spotId, timeScale: img.synthetic?.BOOL ? REPLAY_TIME_SCALE : 1 }) };
}

export const handler = async (e: DynamoDBStreamEvent) => {
  for (const r of e.Records) {
    const img = r.dynamodb?.NewImage as Record<string, AttributeValue> | undefined;
    if (!img) continue;
    try {
      await sfn.send(new StartExecutionCommand({ stateMachineArn: process.env.CASE_LIFECYCLE_ARN, ...executionFor(img, r.eventID!) }));
    } catch (err) {
      if (!(err instanceof ExecutionAlreadyExists)) throw err; // anything else: the stream retries the batch
    }
  }
};
