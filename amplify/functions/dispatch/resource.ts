import { defineFunction } from '@aws-amplify/backend';

// Runs /core dispatch() on the triggers in §4.3 (a spot opens, a van becomes free) and writes each spot's result
// through the dispatchSpot mutation (AppSync, IAM), so onChange reaches /desk and /van.
export const dispatch = defineFunction({
  name: 'dispatch',
  entry: './handler.ts',
  timeoutSeconds: 30,
  memoryMB: 256,
  resourceGroupName: 'data',
});
