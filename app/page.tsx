import Link from 'next/link';

export default function Home() {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Night Round</h1>
      <p className="max-w-2xl">
        A night-desk dispatcher for Delhi’s cold-wave nights: reports come in, a bed of the right type is held, and the nearest
        rescue van gets the job, with an escalation ladder so no case is dropped.
      </p>
      <ul className="list-disc space-y-1 pl-6">
        <li><Link className="underline" href="/replay">Replay a real night</Link> (no sign-in)</li>
        <li><Link className="underline" href="/login">Sign in</Link> to the night desk or a van</li>
      </ul>
    </div>
  );
}
