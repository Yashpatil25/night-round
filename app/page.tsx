import Link from 'next/link';

const STEPS = [
  ['1', 'Reports become cases', 'Repeat reports of the same person count once; a different person at the same spot adds up. No names, no photos.'],
  ['2', 'A bed is held first', 'The highest-risk case gets a bed of the right type (women, men, family) before any van moves.'],
  ['3', 'No case is dropped', 'A van that doesn’t answer is escalated: amber at 3 minutes, reassigned at 5 or 10, and the bed stays with the person.'],
] as const;

const PATHS = [
  { href: '/replay', icon: '▶', who: 'Visitors and judges', title: 'Watch a real night', cta: 'Replay a night',
    text: 'One click, no sign-in. See every decision Night Round makes on a real cold night in Old Delhi, explained step by step.' },
  { href: '/report', icon: '✋', who: 'Passers-by', title: 'Report someone in the cold', cta: 'Make a report',
    text: 'Say where, who and how many. No names, no photos. You get a link that tells you when they are inside.' },
  { href: '/login', icon: '🚐', who: 'Night desk and van crews', title: 'Run tonight’s rescues', cta: 'Sign in',
    text: 'The desk sees every case by risk and every van. Crews get their next job with a Hindi voice instruction.' },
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

      <section aria-labelledby="paths-h" className="space-y-3">
        <h2 id="paths-h" className="section-title text-lg">What do you want to do?</h2>
        <div className="grid gap-4 md:grid-cols-3">
          {PATHS.map((p) => (
            <Link key={p.href} href={p.href} className="card-pad group flex flex-col transition hover:-translate-y-0.5 hover:border-slate-300 hover:shadow-md">
              <span className="text-2xl" aria-hidden="true">{p.icon}</span>
              <span className="label mt-3">{p.who}</span>
              <span className="mt-1 text-lg font-semibold text-ink">{p.title}</span>
              <span className="mt-1 flex-1 text-sm text-slate-600">{p.text}</span>
              <span className="mt-4 text-sm font-semibold text-ink group-hover:text-amber-700">{p.cta} →</span>
            </Link>
          ))}
        </div>
      </section>

      <section aria-labelledby="how-h" className="space-y-3">
        <h2 id="how-h" className="section-title text-lg">How Night Round works</h2>
        <div className="grid gap-4 md:grid-cols-3">
          {STEPS.map(([n, title, text]) => (
            <article key={n} className="card-pad">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-lamp-soft text-sm font-bold text-amber-700">{n}</span>
              <h3 className="mt-3 section-title">{title}</h3>
              <p className="mt-1 text-sm text-slate-600">{text}</p>
            </article>
          ))}
        </div>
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
    </div>
  );
}
