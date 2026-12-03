'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { endonym } from '@/lib/languages';

/**
 * Switch the UI language, staying on the same page. Shown only when the market offers more than one
 * language. Plain links (works without JavaScript); the locale middleware remembers the choice.
 */
export function LanguageSwitcher({ languages, current, label, className = '', compact = false }: {
  languages: string[]; current: string; label: string; className?: string;
  /** On phones, show only the other language(s), to save header space. */
  compact?: boolean;
}) {
  const pathname = usePathname() ?? `/${current}`;
  if (languages.length < 2) return null;
  const rest = pathname.split('/').slice(2).join('/');
  return (
    <nav aria-label={label} className={`flex items-center gap-1 ${className}`}>
      {languages.map((lang) => (
        <Link
          key={lang}
          href={`/${lang}${rest ? `/${rest}` : ''}`}
          hrefLang={lang}
          lang={lang}
          aria-current={lang === current ? 'true' : undefined}
          className={`min-h-11 items-center rounded-md px-2 text-small text-ink-2 hover:bg-sunken hover:text-ink aria-[current]:font-medium aria-[current]:text-ink ${lang === current && compact ? 'hidden sm:inline-flex' : 'inline-flex'}`}
        >
          {endonym(lang)}
        </Link>
      ))}
    </nav>
  );
}
