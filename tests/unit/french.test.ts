import { describe, expect, it } from 'vitest';
import { formatMoney } from '@/lib/money';
import { renderNotification } from '@/server/render-notification';
import { endonym } from '@/lib/languages';

const NBSP = /[  ]/;

describe('notifications in French', () => {
  it('uses the French catalog and French quotes', () => {
    const { title, body, sms } = renderNotification('fr', 'errand_accepted', { title: 'Retirer un colis', runner: 'Ada' });
    expect(title).toBe('Un Runner a accepté votre mission');
    expect(body).toBe('Ada a accepté « Retirer un colis ».');
    expect(sms.startsWith('Errand.markets :')).toBe(true);
  });

  it('formats prices for a French reader in the market’s currency', () => {
    const { body } = renderNotification('fr-NG', 'errand_nearby', {
      title: 'Livraison', priceMinor: '150000', currency: 'NGN', minorUnit: 2, displaySymbol: null, formatLocale: 'en-NG',
    });
    expect(body).toMatch(/^Livraison · 1\s?500,00\s?₦$/u);
    expect(body).toMatch(NBSP);
  });

  it('formats reminder times in the reader’s language and the market’s time zone', () => {
    const payload = { title: 'Courses', whenAt: '2026-12-03T16:30:00Z', timeZone: 'Africa/Lagos', formatLocale: 'en-NG' };
    expect(renderNotification('fr', 'confirm_reminder', payload).body).toContain('le 3 déc. 2026');
    expect(renderNotification('fr', 'confirm_reminder', payload).body).toContain('17:30');
    expect(renderNotification('en', 'confirm_reminder', payload).body).toContain('3 Dec 2026, 17:30');
  });

  it('falls back to English for a language without a catalog', () => {
    expect(renderNotification('pt', 'errand_taken', { title: 'X' }).title).toBe('Errand taken');
  });
});

describe('money in French locales', () => {
  it('shows ₦ rather than the ISO code when the locale has no local symbol', () => {
    expect(formatMoney(150000n, { code: 'NGN', minorUnit: 2 }, 'fr-NG')).toMatch(/^1\s500,00\s₦$/u);
    expect(formatMoney(150000n, { code: 'NGN', minorUnit: 2 }, 'en-NG')).toBe('₦1,500.00');
  });
  it('keeps local symbols and zero-decimal currencies', () => {
    expect(formatMoney(1500n, { code: 'XOF', minorUnit: 0 }, 'fr-SN')).toMatch(/^1\s500\sF\sCFA$/u);
    expect(formatMoney(150000n, { code: 'XCD', minorUnit: 2, displaySymbol: 'EC$' }, 'fr-VC')).toMatch(/^1\s500,00\sEC\$$/u);
  });
});

describe('language names', () => {
  it('shows each language in its own name', () => {
    expect(endonym('fr')).toBe('Français');
    expect(endonym('en')).toBe('English');
  });
});
