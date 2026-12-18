import { describe, expect, it } from 'vitest';
import { buildList, laDate } from './build';
import { validateConfig, type OutreachConfig } from './config';
import { AmbiguousWriteError } from './monday/graphql';
import type { OutreachItem } from './segment';
import { FakeOutreachClient } from '../test/fakeClient';
import production from '../config/svbc.json';

const cfg: OutreachConfig = (() => {
  const c = validateConfig(production);
  return {
    ...c,
    outreach: { ...c.outreach, boardId: '100' },
    pipelines: [{ name: 'Sponsorships', boardId: '200', orgColumn: 'Org', stageColumn: 'Stage', yearColumn: 'Year', eventColumn: 'Event' }],
  };
})();

const NOW = Date.parse('2026-12-18T20:00:00Z');
const lines: Record<string, unknown>[] = [];
const log = (l: Record<string, unknown>) => { lines.push(l); };

function setup(itemOver: Partial<OutreachItem> = {}) {
  const c = new FakeOutreachClient();
  c.items.set('1', { id: '1', groupTitle: '2027', kindLabel: 'Lapsed', events: ['BTWD'], yearsBack: null, campaignYear: null, companies: [], recipients: [], excluded: null, ...itemOver });
  c.orgs = [
    // Lapsed: a 2023 BTWD sponsorship gift
    { id: 'o1', name: 'Acme', doNotSolicit: false, sponsorProspect: false, ledgerJson: JSON.stringify([[501, '2023-04-01', 500000, 'Sponsorship', 'Received', null]]) },
    // Lapsed too, but Do Not Solicit
    { id: 'o2', name: 'Bolt', doNotSolicit: true, sponsorProspect: false, ledgerJson: JSON.stringify([[502, '2022-04-01', 100000, 'Sponsorship', 'Received', null]]) },
    // Current: a 2026 pipeline item at a committed stage
    { id: 'o3', name: 'Cog', doNotSolicit: false, sponsorProspect: false, ledgerJson: null },
    // Lapsed, nobody to email
    { id: 'o4', name: 'Dyn', doNotSolicit: false, sponsorProspect: false, ledgerJson: JSON.stringify([[504, '2021-04-01', 100000, 'In Kind Donation / Sponsorship', 'Received (Historical)', null]]) },
  ];
  c.cycles = new Map([['501', '2023 BTWD'], ['502', '2022 BTWD'], ['504', '2021 BTWD']]);
  c.pipelines.set('200', [{ orgIds: ['o3'], stage: 'Awarded', yearText: '2026', eventText: 'BTWD', groupTitle: '2026 BTWD' }]);
  c.contacts = [
    { id: 'a1', name: 'Ann', orgId: 'o1', personId: 'p1', status: 'Current', hasWorkEmail: true, consent: 'Subscribed' },
    { id: 'a2', name: 'Ben', orgId: 'o1', personId: 'p2', status: 'Current', hasWorkEmail: true, consent: 'Cleaned' },
    { id: 'a3', name: 'Cal', orgId: 'o3', personId: 'p3', status: 'Current', hasWorkEmail: true, consent: null },
  ];
  c.people = new Map([['p1', false], ['p2', false], ['p3', false]]);
  return c;
}

const run = (c: FakeOutreachClient, write = true, now = NOW) => buildList('1', { cfg, client: c, write, now: () => now, log });

describe('buildList', () => {
  it('builds a Lapsed list and tells Martha what it did', async () => {
    const c = setup();
    const out = await run(c);
    expect(out).toEqual({ kind: 'built', companies: 2, recipients: 1, noContact: 1, excluded: 2, inPlay: 0, unmapped: 0 });
    const { write } = c.builds[0]!;
    expect(write.companies).toEqual(['o1', 'o4']);
    expect(write.recipients).toEqual(['a1']);
    expect(write.noContact).toEqual(['o4']);
    expect(write.built).toBe('2026-12-18');
    expect(write.excluded).toMatch(/^Do Not Solicit companies: Bolt\nCleaned: Ben \(Acme\)\n\nBuild check: [0-9a-f]{16}$/);
    expect(c.updates[0]!.body).toMatch(/^Build list for 2027: 2 companies, 1 recipient\./);
  });

  it('never logs a name', async () => {
    lines.length = 0;
    await run(setup());
    const text = JSON.stringify(lines);
    for (const name of ['Acme', 'Bolt', 'Ann', 'Ben', 'Cal', 'Dyn']) expect(text).not.toContain(name);
  });

  it('builds Current from a committed pipeline item', async () => {
    const c = setup({ kindLabel: 'Current' });
    await run(c);
    expect(c.builds[0]!.write.companies).toEqual(['o3']);
    expect(c.builds[0]!.write.recipients).toEqual(['a3']);
  });

  it('a second press rebuilds without a warning', async () => {
    const c = setup();
    await run(c);
    expect((await run(c, true, NOW + 60_000)).kind).toBe('built');
    expect(c.builds).toHaveLength(2);
  });

  it('warns after a hand edit and replaces only on a second press', async () => {
    const c = setup();
    await run(c);
    c.items.get('1')!.recipients.push('a9');
    expect((await run(c, true, NOW + 60_000)).kind).toBe('warned');
    expect(c.builds).toHaveLength(1);
    expect(c.excludedWrites[0]!.text).toMatch(/Replace requested: 2026-12-18T20:01:00.000Z$/);
    expect(c.updates.at(-1)!.body).toMatch(/press Build list again within 15 minutes/);
    expect((await run(c, true, NOW + 65_000)).kind).toBe('double-press');
    expect((await run(c, true, NOW + 120_000)).kind).toBe('built');
    expect(c.builds).toHaveLength(2);
  });

  it('Hand-picked leaves Companies alone and emails nobody at a Do Not Solicit company', async () => {
    const c = setup({ kindLabel: 'Hand-picked', companies: ['o1', 'o2'] });
    const out = await run(c);
    expect(out.kind).toBe('built');
    const { write } = c.builds[0]!;
    expect(write.companies).toBeUndefined();
    expect(write.recipients).toEqual(['a1']);
    expect(write.noContact).toEqual([]);
    expect(write.excluded).toMatch(/Do Not Solicit companies: Bolt/);
  });

  it('writes nothing and posts nothing in a dry run', async () => {
    const c = setup();
    const out = await run(c, false);
    expect(out.kind).toBe('built');
    expect(c.builds).toEqual([]);
    expect(c.updates).toEqual([]);
  });

  it('posts the problems and writes nothing for bad settings', async () => {
    const c = setup({ kindLabel: null });
    expect((await run(c)).kind).toBe('invalid');
    expect(c.builds).toEqual([]);
    expect(c.updates[0]!.body).toMatch(/Segment Kind is empty/);
  });

  it('refuses an item it cannot find or on another board', async () => {
    const c = setup();
    expect((await buildList('9', { cfg, client: c, write: true, log })).kind).toBe('not-found');
    c.boardId = '999';
    expect((await run(c)).kind).toBe('wrong-board');
    expect(c.builds).toEqual([]);
  });

  it('does not retry into a second update when Monday may already have it', async () => {
    const c = setup();
    c.failUpdateWith = new AmbiguousWriteError('timeout', {});
    expect((await run(c)).kind).toBe('built');
    c.failUpdateWith = new Error('boom');
    await expect(run(c, true, NOW + 60_000)).rejects.toThrow('boom');
  });
});

describe('laDate', () => {
  it('uses the Pacific date', () => {
    expect(laDate(Date.parse('2026-12-19T05:00:00Z'))).toBe('2026-12-18');
  });
});
