import type { ReactNode } from 'react';
import Link from 'next/link';
import ConfigureAmplify from './components/ConfigureAmplify';
import Footer from './components/Footer';
import './globals.css';

export const metadata = { title: 'Night Round', description: 'Night desk dispatch for Delhi’s winter shelters' };

const NAV = [
  ['/replay', 'Replay a night'],
  ['/desk', 'Night desk'],
  ['/van', 'Van'],
  ['/login', 'Sign in'],
] as const;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
        <ConfigureAmplify />
        <header className="border-b border-slate-200 bg-white">
          <nav aria-label="Main" className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
            <Link href="/" className="text-lg font-semibold">Night Round</Link>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {NAV.map(([href, label]) => (
                <li key={href}><Link href={href} className="underline-offset-4 hover:underline">{label}</Link></li>
              ))}
            </ul>
          </nav>
        </header>
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6">{children}</main>
        <Footer />
      </body>
    </html>
  );
}
