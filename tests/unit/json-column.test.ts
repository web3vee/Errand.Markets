import { describe, expect, it } from 'vitest';
import { decodeJson } from '../../db/schema/json';

describe('jsonb column decoding', () => {
  it('passes real JSON values through', () => {
    expect(decodeJson({ en: 'Wuse 2' })).toEqual({ en: 'Wuse 2' });
    expect(decodeJson([1, 2])).toEqual([1, 2]);
    expect(decodeJson(null)).toBeNull();
    expect(decodeJson(5)).toBe(5);
  });
  it('parses raw jsonb text from the driver', () => {
    expect(decodeJson('{"en":"Wuse 2"}')).toEqual({ en: 'Wuse 2' });
    expect(decodeJson('"plain"')).toBe('plain');
  });
  it('unwraps JSON stored inside a JSON string, even twice', () => {
    const once = JSON.stringify({ en: 'Kingstown' });
    expect(decodeJson(JSON.stringify(once))).toEqual({ en: 'Kingstown' });
    expect(decodeJson(JSON.stringify(JSON.stringify(once)))).toEqual({ en: 'Kingstown' });
  });
  it('leaves ordinary strings alone', () => {
    expect(decodeJson('Garki')).toBe('Garki');
    expect(decodeJson('{not json')).toBe('{not json');
  });
});
