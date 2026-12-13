'use client';

import { useEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { usePathname } from 'next/navigation';

/**
 * A native <details> dropdown (still opens and closes without JavaScript) that, once hydrated,
 * closes as soon as the user presses anywhere outside it, taps a link inside it, presses Escape,
 * or the route changes.
 */
export function Dropdown({ children, ...props }: ComponentPropsWithoutRef<'details'>) {
  const ref = useRef<HTMLDetailsElement>(null);
  const pathname = usePathname();

  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [pathname]);

  useEffect(() => {
    const close = () => { if (ref.current?.open) ref.current.open = false; };
    const onPointerDown = (e: PointerEvent) => {
      const el = ref.current;
      if (el?.open && !el.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ref.current?.open) {
        close();
        ref.current.querySelector('summary')?.focus();
      }
    };
    const onClick = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest('a')) close();
    };
    const el = ref.current;
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    el?.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      el?.removeEventListener('click', onClick);
    };
  }, []);

  return <details ref={ref} {...props}>{children}</details>;
}
