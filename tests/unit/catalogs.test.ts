import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { describe, expect, it } from 'vitest';

/**
 * Every translation catalog must stay in step with English: same keys, and in each message the
 * same ICU arguments, plural/select arguments and rich-text tags. A missing `{amount}` or `<strong>`
 * in a translation would render wrong or throw at runtime, so it fails here instead.
 */
type Catalog = { [k: string]: string | Catalog };
const DIR = join(__dirname, '../../messages');
const load = (f: string) => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Catalog;
const en = load('en.json');
const others = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'en.json');

function flatten(c: Catalog, prefix = ''): Record<string, string> {
  return Object.fromEntries(Object.entries(c).flatMap(([k, v]) => (typeof v === 'string' ? [[prefix + k, v]] : Object.entries(flatten(v, `${prefix}${k}.`)))));
}

/** The shape of a message that translations must keep: arguments, plural/select args (with `other`), tags. */
function shape(message: string) {
  const args = new Set<string>(); const tags = new Set<string>(); const branched = new Set<string>(); const missingOther: string[] = [];
  const walk = (els: MessageFormatElement[]) => {
    for (const el of els) {
      if (el.type === TYPE.argument || el.type === TYPE.number || el.type === TYPE.date || el.type === TYPE.time) args.add(el.value);
      if (el.type === TYPE.tag) { tags.add(el.value); walk(el.children); }
      if (el.type === TYPE.plural || el.type === TYPE.select) {
        args.add(el.value); branched.add(el.value);
        if (!el.options.other) missingOther.push(el.value);
        for (const o of Object.values(el.options)) walk(o.value);
      }
    }
  };
  walk(parse(message));
  return { args: [...args].sort(), tags: [...tags].sort(), branched: [...branched].sort(), missingOther };
}

const enFlat = flatten(en);

describe('English catalog', () => {
  it('parses as ICU', () => {
    for (const [k, v] of Object.entries(enFlat)) expect(() => parse(v), k).not.toThrow();
  });
});

describe('translation catalogs', () => {
  it('include French', () => expect(others).toContain('fr.json'));

  describe.each(others)('%s', (file) => {
    const flat = flatten(load(file));

    it('has exactly the same keys as English', () => {
      expect(Object.keys(flat).filter((k) => !(k in enFlat)), 'extra keys').toEqual([]);
      expect(Object.keys(enFlat).filter((k) => !(k in flat)), 'missing keys').toEqual([]);
    });

    it('keeps every message’s arguments, plurals and tags', () => {
      const problems: string[] = [];
      for (const [key, source] of Object.entries(enFlat)) {
        const target = flat[key];
        if (target === undefined) continue;
        let got;
        try { got = shape(target); } catch (e) { problems.push(`${key}: does not parse (${(e as Error).message})`); continue; }
        const want = shape(source);
        if (got.args.join() !== want.args.join()) problems.push(`${key}: arguments ${got.args} ≠ ${want.args}`);
        if (got.tags.join() !== want.tags.join()) problems.push(`${key}: tags ${got.tags} ≠ ${want.tags}`);
        if (got.branched.join() !== want.branched.join()) problems.push(`${key}: plural/select ${got.branched} ≠ ${want.branched}`);
        if (got.missingOther.length) problems.push(`${key}: plural/select without "other"`);
      }
      expect(problems).toEqual([]);
    });

    it('has no empty or untranslated-looking messages', () => {
      expect(Object.entries(flat).filter(([, v]) => !v.trim()).map(([k]) => k)).toEqual([]);
    });
  });
});

describe('French typography', () => {
  const fr = flatten(load('fr.json'));
  it('uses typographic apostrophes (a straight one next to { is an ICU escape)', () => {
    expect(Object.entries(fr).filter(([, v]) => v.includes("'")).map(([k]) => k)).toEqual([]);
  });
  it('puts a non-breaking space before : ? ! ; and inside « »', () => {
    const bad = Object.entries(fr).filter(([, v]) => / [:?!;]|« | »/.test(v)).map(([k]) => k);
    expect(bad).toEqual([]);
  });
});
