'use client';
// /report and /s/[token] talk to AWS AppSync with the public API key (shared/api.md): submitReport returns a receipt only
// (never the spot), and getStatus returns the reporter's one status line, nothing else.
import { generateClient } from 'aws-amplify/data';
import type { Schema } from '../../../amplify/data/resource';
import { explain, toInput, type ReportForm } from './report';

let client: ReturnType<typeof generateClient<Schema>> | undefined;
const api = () => (client ??= generateClient<Schema>({ authMode: 'apiKey' })); // after ConfigureAmplify (root layout)

export type Receipt = { statusToken: string; statusLine: string };
export class ReportError extends Error {}

const messages = (errors?: readonly { message: string }[]) => errors?.map((e) => e.message).join('; ') ?? '';

/** Send the confirmed report. Resolves with the receipt, or throws a ReportError in the reporter's words. */
export async function submitReport(form: ReportForm): Promise<Receipt> {
  let r;
  try {
    r = await api().mutations.submitReport(toInput(form));
  } catch (e) {
    throw new ReportError(explain(e instanceof Error ? e.message : messages((e as { errors?: { message: string }[] })?.errors) || String(e)));
  }
  if (r.errors?.length) throw new ReportError(explain(messages(r.errors)));
  const d = r.data;
  if (!d) throw new ReportError(explain('no answer'));
  if (!d.ok || !d.statusToken) throw new ReportError(explain(d.code));
  return { statusToken: d.statusToken, statusLine: d.statusLine ?? 'Reported. Finding a van and a bed.' };
}

export type Status = { statusLine: string; done: boolean; updatedAt: string };
/** The status line for a token, or null for an unknown one. Throws a plain Error when the server can't be reached. */
export async function getStatus(token: string): Promise<Status | null> {
  const r = await api().queries.getStatus({ token });
  if (r.errors?.length) throw new Error(messages(r.errors));
  return (r.data as Status | null) ?? null;
}
