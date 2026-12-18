import { defineFunction } from '@aws-amplify/backend';

// startReplay / stopReplay / getReplay (desk), and the Live replay feeder: the same Lambda invoked asynchronously,
// sending the night's synthetic reports at their scaled times and playing the crews. 15 min, then it re-invokes itself.
export const replay = defineFunction({
  name: 'replay',
  entry: './handler.ts',
  timeoutSeconds: 900,
  memoryMB: 256,
  resourceGroupName: 'data',
});
