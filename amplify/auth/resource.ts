import { defineAuth } from '@aws-amplify/backend';

// Cognito sign-in for /desk and /van (CLAUDE.md §6.7). Demo accounts are added later.
export const auth = defineAuth({
  loginWith: { email: true },
  groups: ['desk', 'van'],
});
