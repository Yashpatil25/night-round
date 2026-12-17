import type { ReactNode } from 'react';

// Placeholder root layout from the skeleton PR (B). /app is C's folder: replace freely.
export const metadata = { title: 'Night Round' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
