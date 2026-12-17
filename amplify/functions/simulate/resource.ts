import { defineFunction } from '@aws-amplify/backend';

// simulateNight + compareNights (CLAUDE.md §6.7): 512 MB, 30 s, 1-day logs (backend.ts aspect).
export const simulate = defineFunction({
  name: 'simulate',
  entry: './handler.ts',
  timeoutSeconds: 30,
  memoryMB: 512,
  // In the data stack: it is a resolver AND reads the Shelter table (avoids a nested-stack cycle).
  resourceGroupName: 'data',
});
