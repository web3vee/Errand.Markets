import { describe, expect, it } from 'vitest';
import { contactGuardApplies, findContactDetails } from '@/modules/messaging/domain/contact-guard';
import { FULL_DETAIL_STATUSES } from '@/modules/errands/domain/state-machine';

const ng = (s: string) => findContactDetails(s, 'NG');
const vc = (s: string) => findContactDetails(s, 'VC');

describe('contact details in chat', () => {
  it.each([
    'call me 08031234567',
    'my number is 0803 123 4567',
    '0803-123-4567 whatsapp',
    '+234 803 123 4567',
    '234 803 123 4567',
    '0 8 0 3 1 2 3 4 5 6 7',
    '0803.123.4567',
    'zero eight zero three one two three four five six seven',
    '08o3 123 4567',
    'O8031234567 is my line',
    'text 0803 123 then 4567',
  ])('NG phone: %s', (s) => expect(ng(s)).toContain('phone'));

  it.each(['784 430 1234', '(784) 430-1234', '+1 784 430 1234', '4301234 is my cell'])('VC phone: %s', (s) => expect(vc(s)).toContain('phone'));

  it('UK and other foreign numbers', () => expect(ng('reach me on +44 7911 123456')).toContain('phone'));

  it.each(['ada.obi@gmail.com', 'email me: ada@yahoo.co.uk', 'ada at gmail dot com', 'ada(at)gmail(dot)com'])('email: %s', (s) => expect(ng(s)).toContain('email'));
  it.each(['wa.me/2348031234567', 'https://t.me/adaobi', 'chat.whatsapp.com/abc', 'instagram.com/ada'])('link: %s', (s) => expect(ng(s)).toContain('link'));
  it.each(['send it to 0123456789 GTBank', 'opay 81234567', 'account number: 2087 6543 21'])('bank: %s', (s) => expect(ng(s).length).toBeGreaterThan(0));

  it.each([
    'I can do it for ₦2,500,000',
    'Price is 2,500,000 naira',
    'N1500000 is too much',
    'EC$1250.00 total',
    'meet at 10:30 by the gate',
    'ticket #44, two shirts',
    'it is 2 kg, about 30 minutes away',
    'one or two items, three at most',
    'the shop on 12 Aminu Kano Crescent',
    'order 552311',
    'I will be there at 5pm, gate 3',
    'Is the box heavy?',
    'meet me at the mall dot entrance',
  ])('not flagged: %s', (s) => expect(ng(s)).toEqual([]));
});

describe('when the guard applies', () => {
  it('until the errand is paid for, and always for Runners who were not chosen', () => {
    expect(contactGuardApplies('open', 'r1', null, FULL_DETAIL_STATUSES)).toBe(true);
    expect(contactGuardApplies('offer_accepted', 'r1', 'r1', FULL_DETAIL_STATUSES)).toBe(true);
    expect(contactGuardApplies('funded', 'r1', 'r1', FULL_DETAIL_STATUSES)).toBe(false);
    expect(contactGuardApplies('in_progress', 'r1', 'r1', FULL_DETAIL_STATUSES)).toBe(false);
    expect(contactGuardApplies('funded', 'r2', 'r1', FULL_DETAIL_STATUSES)).toBe(true);
    expect(contactGuardApplies('cancelled', 'r1', 'r1', FULL_DETAIL_STATUSES)).toBe(true);
  });
});

describe('contact details in a market spanning several countries (SN + CI)', () => {
  const xw = (s: string) => findContactDetails(s, ['SN', 'CI']);
  it.each([
    'appelle-moi au 70 123 45 67',          // Senegal, national format
    '+221 70 123 45 67',
    'mon numéro 01 23 45 67 89',            // Côte d'Ivoire, national format
    '+225 07 08 09 10 11',
    'écris au 70 123 puis 45 67',           // split up by words (no per-country pattern needed)
  ])('phone: %s', (s) => expect(xw(s)).toContain('phone'));

  it.each([
    'Je peux le faire pour 1 500 F CFA',
    'Prix : 25 000 F CFA',
    'rendez-vous à 10 h 30 devant la porte',
    'commande 552311',
    'deux sacs, environ 3 kg',
  ])('not flagged: %s', (s) => expect(xw(s)).toEqual([]));

  it('a single region still works, and Nigeria keeps its own rules', () => {
    expect(findContactDetails('0803 123 4567', ['NG'])).toEqual(findContactDetails('0803 123 4567', 'NG'));
    expect(findContactDetails('call 0803 123 4567', ['SN', 'NG'])).toContain('phone');
  });
});
