import { describe, it, expect } from 'vitest';
import { optOutAddresses, planSeed, summarize } from './seed-member-emails-off-lib.mjs';

const opts = { tag: 'renewal-opt-out', interestId: 'ri' };

describe('optOutAddresses', () => {
  it('takes members tagged renewal-opt-out or with Renewal Reminders unticked, lower-cased', () => {
    const set = optOutAddresses([
      { email_address: 'Tag@x.org', tags: [{ name: 'renewal-opt-out' }], interests: { ri: true } },
      { email_address: 'off@x.org', tags: [], interests: { ri: false } },
      { email_address: 'on@x.org', tags: [{ name: 'other' }], interests: { ri: true } },
      { email_address: 'nokey@x.org', tags: [], interests: { other: false } },
      { email_address: 'bare@x.org' },
    ], opts);
    expect([...set].sort()).toEqual(['off@x.org', 'tag@x.org']);
  });
  it('uses only the tag when no interest id is configured', () => {
    const set = optOutAddresses([
      { email_address: 'a@x.org', tags: [], interests: { ri: false } },
      { email_address: 'b@x.org', tags: [{ name: 'renewal-opt-out' }] },
    ], { tag: 'renewal-opt-out', interestId: null });
    expect([...set]).toEqual(['b@x.org']);
  });
});

describe('planSeed', () => {
  const cols = { emailColumn: 'e', offColumn: 'o' };
  const items = [
    { id: '1', e: ' A@x.org ', o: '' },
    { id: '2', e: 'a@x.org', o: 'v' },
    { id: '3', e: 'b@x.org', o: '' },
    { id: '4', e: 'c@x.org', o: '' },
    { id: '5', e: '', o: '' },
  ];
  it('ticks unticked People items by address, skips ticked ones, counts addresses with no item', () => {
    const r = planSeed(new Set(['a@x.org', 'b@x.org', 'gone@x.org']), items, cols);
    expect(r.itemIds).toEqual(['1', '3']);
    expect(r).toMatchObject({ addresses: 3, noPeopleMatch: 1, alreadyOff: 1 });
  });
  it('never lists an address in its result', () => {
    expect(JSON.stringify(planSeed(new Set(['gone@x.org']), items, cols))).not.toContain('@');
  });
});

describe('summarize', () => {
  it('is counts only', () => {
    const r = planSeed(new Set(['b@x.org']), [{ id: '3', e: 'b@x.org', o: '' }], { emailColumn: 'e', offColumn: 'o' });
    expect(summarize(r)).toEqual({ addresses: 1, noPeopleMatch: 0, alreadyOff: 0, toTick: 1 });
  });
});
