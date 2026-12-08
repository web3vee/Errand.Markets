'use client';

import * as Sentry from '@sentry/nextjs';
import { useEffect } from 'react';

/** Last-resort error page (the root layout itself failed). Reported to Sentry when it's configured. */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { Sentry.captureException(error); }, [error]);
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', padding: '3rem 1.5rem', maxWidth: '32rem', margin: '0 auto' }}>
        <h1 style={{ fontSize: '1.5rem' }}>Something went wrong</h1>
        <p>Sorry, this page couldn’t load. Please try again.</p>
        {error.digest ? <p style={{ color: '#666', fontSize: '0.875rem' }}>Reference: {error.digest}</p> : null}
        <button type="button" onClick={reset} style={{ marginTop: '1rem', padding: '0.75rem 1.25rem' }}>Try again</button>
      </body>
    </html>
  );
}
