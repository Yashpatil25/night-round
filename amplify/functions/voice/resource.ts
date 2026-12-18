import { defineFunction } from '@aws-amplify/backend';

// getOfferVoice (van + desk): the Hindi job line for a spot, Polly (Kajal, neural, hi-IN) once per distinct text, cached in S3.
export const voice = defineFunction({
  name: 'voice',
  entry: './handler.ts',
  timeoutSeconds: 15,
  memoryMB: 256,
  resourceGroupName: 'data',
});
