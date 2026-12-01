import { describe, it, expect } from 'vitest';
import { mondayCities, planBackfill } from './backfill-city-lib.mjs';

describe('mondayCities', () => {
  it('maps each address to its trimmed city, lower-casing the address', () => {
    const cities = mondayCities([{ email: ' Pat@X.org ', city: ' Daly City ' }]);
    expect([...cities]).toEqual([['pat@x.org', 'Daly City']]);
  });

  it('ignores items with no address or no city', () => {
    expect(mondayCities([{ email: '', city: 'San Jose' }, { email: 'a@x.org', city: '  ' }]).size).toBe(0);
  });

  it('keeps one city when items agree (case aside or one blank), and null when they disagree', () => {
    const cities = mondayCities([
      { email: 'same@x.org', city: 'San Jose' }, { email: 'same@x.org', city: 'SAN JOSE' }, { email: 'same@x.org', city: '' },
      { email: 'two@x.org', city: 'San Jose' }, { email: 'two@x.org', city: 'Palo Alto' }, { email: 'two@x.org', city: 'San Jose' },
    ]);
    expect(cities.get('same@x.org')).toBe('San Jose');
    expect(cities.get('two@x.org')).toBeNull();
  });

  it('lets People own an address: Historical only supplies one People does not hold', () => {
    const cities = mondayCities(
      [{ email: 'both@x.org', city: 'San Jose' }, { email: 'blank@x.org', city: '' }],
      [{ email: 'both@x.org', city: 'Gilroy' }, { email: 'blank@x.org', city: 'Gilroy' }, { email: 'old@x.org', city: 'Milpitas' }],
    );
    expect(cities.get('both@x.org')).toBe('San Jose');
    expect(cities.has('blank@x.org')).toBe(false);
    expect(cities.get('old@x.org')).toBe('Milpitas');
  });
});

describe('planBackfill', () => {
  const cities = new Map([['fill@x.org', 'San Jose'], ['same@x.org', 'San Jose'], ['case@x.org', 'San Jose'], ['moved@x.org', 'Palo Alto'], ['two@x.org', null]]);
  const member = (email, city) => ({ email_address: email, merge_fields: { MMERGE25: city } });

  it('writes only where the field differs from Monday, and counts each case', () => {
    const { writes, counts } = planBackfill([
      member('Fill@x.org', ''), member('same@x.org', ' San Jose '), member('case@x.org', 'SAN JOSE'),
      member('moved@x.org', 'San Jose'), member('two@x.org', 'Gilroy'), member('nobody@x.org', 'Gilroy'),
      { email_address: 'fill@x.org' },
    ], cities, { tag: 'MMERGE25' });
    expect(writes).toEqual([
      { email: 'fill@x.org', city: 'San Jose', was: '' }, { email: 'case@x.org', city: 'San Jose', was: 'SAN JOSE' },
      { email: 'moved@x.org', city: 'Palo Alto', was: 'San Jose' }, { email: 'fill@x.org', city: 'San Jose', was: '' },
    ]);
    expect(counts).toEqual({ members: 7, noMondayCity: 1, ambiguous: 1, same: 1, fill: 2, caseOnly: 1, replace: 1 });
  });
});
