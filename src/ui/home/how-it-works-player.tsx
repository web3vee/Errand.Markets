'use client';

import { useEffect } from 'react';

/**
 * Plays the "How it works" step animation when the section is reached via its nav link
 * (or a #how URL), and the first time it scrolls into view. Content stays fully visible
 * without JS — the animation is only applied while `data-how-play` is set on the section.
 */
export function HowItWorksPlayer({ sectionId }: { sectionId: string }) {
  useEffect(() => {
    const section = document.getElementById(sectionId);
    if (!section) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let inView = false;
    let pending = window.location.hash === `#${sectionId}`;
    let playedOnce = false;

    const play = () => {
      pending = false;
      playedOnce = true;
      section.removeAttribute('data-how-play');
      void section.offsetWidth; // restart the CSS animation
      section.setAttribute('data-how-play', '');
    };

    const io = new IntersectionObserver(
      ([entry]) => {
        inView = entry?.isIntersecting ?? false;
        if (inView && (pending || !playedOnce)) play();
      },
      { threshold: 0.35 },
    );
    io.observe(section);

    const onClick = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.('a[href]');
      if (!link) return;
      const href = link.getAttribute('href') ?? '';
      if (!href.endsWith(`#${sectionId}`)) return;
      link.closest('details')?.removeAttribute('open'); // close the mobile menu
      if (inView) play();
      else pending = true;
    };
    document.addEventListener('click', onClick);

    return () => {
      io.disconnect();
      document.removeEventListener('click', onClick);
    };
  }, [sectionId]);

  return null;
}
