import { defineFunction } from '@aws-amplify/backend';

export const mutations = defineFunction({
  name: 'mutations',
  entry: './handler.ts',
  timeoutSeconds: 10,
  memoryMB: 256,
  // In the data stack: it is a resolver AND reads/writes the model tables (avoids a nested-stack cycle).
  resourceGroupName: 'data',
});
