'use client';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { readSignedInHint } from '@/lib/signed-in-hint';

/** Keeps <html data-signed-in> current across client-side navigations (the head script only runs on full loads). */
export function SignedInSync() {
  const pathname = usePathname();
  useEffect(() => {
    document.documentElement.toggleAttribute('data-signed-in', readSignedInHint(document.cookie));
  }, [pathname]);
  return null;
}
