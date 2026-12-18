import { defineAuth } from '@aws-amplify/backend';

// Cognito sign-in for /desk and /van (CLAUDE.md §6.7). `demo`: judges' accounts (also in desk or van), which may act only
// on synthetic spots (a Live replay); the mutations Lambda enforces it.
export const auth = defineAuth({
  loginWith: { email: true },
  groups: ['desk', 'van', 'demo'],
});
