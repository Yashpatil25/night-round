import Link from 'next/link';

const STEPS = [
  ['1', 'Reports become cases', 'Repeat reports of the same person count once; a different person at the same spot adds up. No names, no photos.'],
  ['2', 'A bed is held first', 'The highest-risk case gets a bed of the right type (women, men, family) before any van moves.'],
  ['3', 'No case is dropped', 'A van that doesn’t answer is escalated: amber at 3 minutes, reassigned at 5 or 10, and the bed stays with the person.'],
] as const;

const AWS = ['Amplify Hosting', 'Cognito', 'AppSync', 'Lambda', 'DynamoDB', 'Step Functions', 'Amazon Location', 'Polly', 'S3'];

export default function Home() {
  return (
    <div className="space-y-10">
      <section className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-ink via-night to-[#1d2a52] px-6 py-12 text-white sm:px-12 sm:py-16">
        <div aria-hidden="true" className="pointer-events-none absolute -right-20 -top-24 h-72 w-72 rounded-full bg-lamp/20 blur-3xl" />
        <div aria-hidden="true" className="pointer-events-none absolute right-16 top-12 hidden h-24 w-24 rounded-full bg-lamp shadow-[0_0_80px_20px_rgba(245,165,36,0.35)] sm:block" />
        <p className="kicker">Delhi · cold-wave nights</p>
        <h1 className="mt-3 max-w-2xl text-4xl font-bold leading-tight tracking-tight sm:text-5xl">
          From a cold street to a <span className="text-lamp">free bed</span>, tonight.
        </h1>
        <p className="mt-4 max-w-2xl text-lg text-slate-300">
          A night-desk dispatcher for Delhi’s cold-wave nights: reports come in, a bed of the right type is held, and the nearest
          rescue van gets the job, with an escalation ladder so no case is dropped.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link href="/replay" className="btn-accent btn-lg">Replay a real night →</Link>
          <Link href="/login" className="btn btn-lg border border-white/25 text-white hover:bg-white/10">Sign in to the desk or a van</Link>
        </div>
        <p className="mt-3 text-sm text-slate-400">The replay needs no sign-in.</p>
      </section>

      <section aria-label="How it works" className="grid gap-4 md:grid-cols-3">
        {STEPS.map(([n, title, text]) => (
          <article key={n} className="card-pad">
            <span className="grid h-8 w-8 place-items-center rounded-full bg-lamp-soft text-sm font-bold text-amber-700">{n}</span>
            <h2 className="mt-3 section-title">{title}</h2>
            <p className="mt-1 text-sm text-slate-600">{text}</p>
          </article>
        ))}
      </section>

      <section className="card-pad flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="sm:w-56">
          <p className="section-title">Runs on AWS</p>
          <p className="text-sm text-slate-500">No AI decides anything: fixed, explainable rules do.</p>
        </div>
        <ul className="flex flex-1 flex-wrap gap-2">
          {AWS.map((s) => <li key={s} className="chip bg-slate-100 px-3 py-1 text-slate-700">{s}</li>)}
        </ul>
      </section>

      <section className="grid gap-4 sm:grid-cols-2">
        <Link href="/report" className="card-pad group transition hover:border-slate-300 hover:shadow-md">
          <p className="section-title">Saw someone out in the cold? →</p>
          <p className="mt-1 text-sm text-slate-600">Report where, who and how many in under a minute, then follow one status line.</p>
        </Link>
        <Link href="/replay" className="card-pad group transition hover:border-slate-300 hover:shadow-md">
          <p className="section-title">Compare the whole night →</p>
          <p className="mt-1 text-sm text-slate-600">Nearest van vs Night Round over 20 replayed nights, computed on AWS Lambda.</p>
        </Link>
      </section>
    </div>
  );
}
