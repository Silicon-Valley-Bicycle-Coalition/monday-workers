import { describe, it, expect } from 'vitest';
import { optOutAddresses, planSeed, summarize } from './seed-member-emails-off-lib.mjs';

const opts = { tag: 'renewal-opt-out' };

// Mailchimp returns every interest on every member, ticked or not, so fixtures carry every key.
const interests = (ri) => ({ ri, other: false });

describe('optOutAddresses', () => {
  it('takes members tagged renewal-opt-out, lower-cased', () => {
    const set = optOutAddresses([
      { email_address: 'Tag@x.org', tags: [{ name: 'renewal-opt-out' }], interests: interests(false) },
      { email_address: 'on@x.org', tags: [{ name: 'other' }], interests: interests(true) },
      { email_address: 'bare@x.org', tags: [] },
    ], opts);
    expect([...set]).toEqual(['tag@x.org']);
  });
  it('ignores an unticked Renewal Reminders interest (every non-active member has one)', () => {
    const set = optOutAddresses([
      { email_address: 'lapsed@x.org', tags: [], interests: interests(false) },
      { email_address: 'b@x.org', tags: [{ name: 'renewal-opt-out' }], interests: interests(false) },
    ], opts);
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
