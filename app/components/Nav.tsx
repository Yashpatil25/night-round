'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const NAV = [
  ['/replay', 'Replay a night'],
  ['/report', 'Report'],
  ['/desk', 'Night desk'],
  ['/van', 'Van'],
] as const;

/** A crescent moon in a lamp-amber disc: the Night Round mark. */
export function Logo({ className = 'h-8 w-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#f5a524" />
      <path d="M20.5 8.5a8.5 8.5 0 1 0 3 13.2 7 7 0 1 1-3-13.2Z" fill="#0b1124" />
    </svg>
  );
}

/** The site header: logo, the main screens (the current one highlighted) and sign-in. */
export default function Nav() {
  const path = usePathname() ?? '/';
  const on = (href: string) => path === href || path.startsWith(`${href}/`);
  return (
    <header className="sticky top-0 z-[1000] border-b border-white/10 bg-ink/95 text-white backdrop-blur">
      <nav aria-label="Main" className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
        <Link href="/" className="flex items-center gap-2.5 text-lg font-bold tracking-tight">
          <Logo />
          Night Round
        </Link>
        <ul className="flex flex-1 flex-wrap items-center gap-1 text-sm">
          {NAV.map(([href, label]) => (
            <li key={href}>
              <Link href={href} aria-current={on(href) ? 'page' : undefined}
                className={`rounded-lg px-3 py-1.5 font-medium transition ${on(href) ? 'bg-white/10 text-white' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
                {label}
              </Link>
            </li>
          ))}
        </ul>
        <Link href="/login" aria-current={on('/login') ? 'page' : undefined}
          className="rounded-lg border border-white/20 px-3 py-1.5 text-sm font-semibold text-white transition hover:border-lamp hover:text-lamp">
          Sign in
        </Link>
      </nav>
    </header>
  );
}
