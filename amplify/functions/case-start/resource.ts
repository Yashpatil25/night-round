import { defineFunction } from '@aws-amplify/backend';

// Starts one CaseLifecycle execution per case, from the Spot table's stream (new spot inserted as `open`).
export const caseStart = defineFunction({
  name: 'case-start',
  entry: './handler.ts',
  timeoutSeconds: 15,
  memoryMB: 128,
  resourceGroupName: 'data',
});
