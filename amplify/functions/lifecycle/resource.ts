import { defineFunction } from '@aws-amplify/backend';

// The Step Functions task for each case step. It calls the caseStep mutation through AppSync (IAM),
// so every offer / amber / reassign reaches the onChange subscription.
export const lifecycle = defineFunction({
  name: 'lifecycle',
  entry: './handler.ts',
  timeoutSeconds: 15,
  memoryMB: 256,
  resourceGroupName: 'data',
});
