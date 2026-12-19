import { fetchAuthSession } from 'aws-amplify/auth';

export type Who = { email: string; groups: string[]; vanId: string | null };

/** The signed-in user, or null. Groups come from the access token's `cognito:groups`; a van's id is its email before `@`. */
export async function whoAmI(): Promise<Who | null> {
  try {
    const { tokens } = await fetchAuthSession();
    if (!tokens?.accessToken) return null;
    const groups = (tokens.accessToken.payload['cognito:groups'] as string[] | undefined) ?? [];
    const email = String(tokens.idToken?.payload.email ?? '');
    return { email, groups, vanId: groups.includes('van') && email.includes('@') ? email.split('@')[0] : null };
  } catch {
    return null;
  }
}
