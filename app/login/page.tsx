'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { confirmSignIn, signIn, signOut } from 'aws-amplify/auth';
import { whoAmI, type Who } from '../lib/session';

const input = 'field';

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

  if (who === undefined) return <p className="text-center text-slate-500">Checking sign-in…</p>;

  if (who) {
    return (
      <div className="card-pad mx-auto max-w-md space-y-4">
        <h1 className="page-title">Signed in</h1>
        <p className="text-slate-600">{who.email} <span className="chip">{who.groups.join(', ') || 'no group'}</span></p>
        <div className="flex flex-wrap gap-2">
          {who.groups.includes('desk') && <Link className="btn-primary" href="/desk">Open the night desk →</Link>}
          {who.groups.includes('van') && <Link className="btn-primary" href="/van">Open van {who.vanId} →</Link>}
        </div>
        <button className="btn-ghost" onClick={async () => { await signOut(); setWho(null); }}>
          Sign out
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="card-pad mx-auto mt-4 max-w-md space-y-5 sm:p-8">
      <div className="space-y-1">
        <p className="kicker !text-amber-600">Night desk · van crews</p>
        <h1 className="page-title">Sign in</h1>
      </div>
      <p className="text-sm text-slate-600">
        For the night desk and van crews. After signing in you go straight to your screen: the desk to the night desk, a crew to its van.
        Accounts are made by the team; there is no sign-up.
      </p>
      {newPassword === null ? (
        <>
          <label className="block space-y-1">
            <span className="text-sm font-medium text-slate-700">Email</span>
            <input className={input} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium text-slate-700">Password</span>
            <input className={input} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        </>
      ) : (
        <label className="block space-y-1">
          <span className="text-sm font-medium text-slate-700">Choose a new password (first sign-in)</span>
          <input className={input} type="password" autoComplete="new-password" required minLength={8} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
        </label>
      )}
      {error && <p role="alert" className="danger">{error}</p>}
      <button className="btn-primary btn-lg w-full" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
      <p className="text-center text-sm text-slate-500">
        No account? You can still <Link className="font-semibold text-ink underline" href="/replay">replay a real night</Link> or{' '}
        <Link className="font-semibold text-ink underline" href="/report">report someone</Link>.
      </p>
    </form>
  );
}
