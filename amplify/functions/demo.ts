// Judges' demo accounts: Cognito group `demo` (on top of desk or van). Shared by the mutations and replay Lambdas.
export const DEMO_GROUP = 'demo';

/** True for a caller in the demo group. Groups come from the identity or the token claims. */
export function isDemo(id: unknown): boolean {
  const i = id as { groups?: unknown; claims?: Record<string, unknown> } | null | undefined;
  const g = i?.groups ?? i?.claims?.['cognito:groups'];
  return Array.isArray(g) && g.includes(DEMO_GROUP);
}
