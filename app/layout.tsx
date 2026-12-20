import type { ReactNode } from 'react';
import { Figtree } from 'next/font/google';
import ConfigureAmplify from './components/ConfigureAmplify';
import Footer from './components/Footer';
import Nav from './components/Nav';
import './globals.css';

// Figtree (SIL Open Font License), self-hosted by next/font at build time: no request to Google from the browser.
const figtree = Figtree({ subsets: ['latin'], variable: '--font-figtree', display: 'swap' });

export const metadata = { title: 'Night Round', description: 'Night desk dispatch for Delhi’s winter shelters' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={figtree.variable}>
      <body className="flex min-h-screen flex-col font-sans text-slate-900">
        <ConfigureAmplify />
        <Nav />
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">{children}</main>
        <Footer />
      </body>
    </html>
  );
}
