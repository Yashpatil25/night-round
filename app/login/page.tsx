'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { confirmSignIn, signIn, signOut } from 'aws-amplify/auth';
import { whoAmI, type Who } from '../lib/session';

const input = 'w-full rounded border border-slate-300 px-3 py-2';

// Sign-in only, no sign-up anywhere: the team creates every account (self sign-up is off in the user pool).
export default function Login() {
  const router = useRouter();
  const [who, setWho] = useState<Who | null | undefined>(undefined);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState<string | null>(null); // set when Cognito asks for a new password
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { whoAmI().then(setWho); }, []);

  async function done() {
    const w = await whoAmI();
    setWho(w);
    if (w?.groups.includes('desk')) router.push('/desk');
    else if (w?.groups.includes('van')) router.push('/van');
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = newPassword === null
        ? await signIn({ username: email.trim(), password })
        : await confirmSignIn({ challengeResponse: newPassword });
      if (r.nextStep.signInStep === 'DONE') await done();
      else if (r.nextStep.signInStep === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') setNewPassword('');
      else setError(`This account needs a sign-in step this page doesn't handle (${r.nextStep.signInStep}). Ask the team.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (who === undefined) return <p>Checking sign-in…</p>;

  if (who) {
    return (
      <div className="max-w-md space-y-3">
        <h1 className="text-2xl font-semibold">Signed in</h1>
        <p>{who.email} ({who.groups.join(', ') || 'no group'})</p>
        <ul className="list-disc pl-6">
          {who.groups.includes('desk') && <li><Link className="underline" href="/desk">Night desk</Link></li>}
          {who.groups.includes('van') && <li><Link className="underline" href="/van">Van {who.vanId}</Link></li>}
        </ul>
        <button className="rounded border border-slate-300 px-3 py-2" onClick={async () => { await signOut(); setWho(null); }}>
          Sign out
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="max-w-md space-y-4">
      <h1 className="text-2xl font-semibold">Sign in</h1>
      <p className="text-sm text-slate-600">For the night desk and van crews. Accounts are made by the team; there is no sign-up.</p>
      {newPassword === null ? (
        <>
          <label className="block space-y-1">
            <span>Email</span>
            <input className={input} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="block space-y-1">
            <span>Password</span>
            <input className={input} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        </>
      ) : (
        <label className="block space-y-1">
          <span>Choose a new password (first sign-in)</span>
          <input className={input} type="password" autoComplete="new-password" required minLength={8} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
        </label>
      )}
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <button className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
