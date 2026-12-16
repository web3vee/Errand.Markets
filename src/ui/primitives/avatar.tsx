import { cn } from '@/lib/cn';
import { initials } from '@/lib/initials';

const SIZES = { sm: 'size-8 text-micro', md: 'size-12 text-small', lg: 'size-20 text-h3', xl: 'size-28 text-h2' } as const;

/**
 * A profile photo, or initials on the accent tint when there is none. The photo is served by
 * /api/media/{id}, which checks who may see it (docs/architecture/30). Decorative by default
 * (the name is always written next to it); pass `alt` when it stands alone.
 */
export function Avatar({ mediaId, name, size = 'md', alt = '', className }: {
  mediaId: string | null | undefined; name: string | null | undefined; size?: keyof typeof SIZES; alt?: string; className?: string;
}) {
  const box = cn('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-accent-soft font-medium text-accent-text ring-1 ring-line', SIZES[size], className);
  if (mediaId) {
    // eslint-disable-next-line @next/next/no-img-element -- private, access-checked media; next/image would cache it publicly
    return <img src={`/api/media/${mediaId}`} alt={alt} className={cn(box, 'object-cover')} loading="lazy" decoding="async" data-testid="avatar-photo" />;
  }
  return <span className={box} role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true} data-testid="avatar-initials">{initials(name)}</span>;
}
