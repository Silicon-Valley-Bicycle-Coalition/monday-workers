import { describe, expect, it } from 'vitest';
import {
  addGifts, addPipeline, chooseCompanies, chooseRecipients, DOUBLE_PRESS_MS, emptyHistory, excludedText, fingerprint,
  overwriteDecision, readChecks, readSettings, REPLACE_WINDOW_MS, withReplaceRequest,
  type AffiliationRecord, type OrgRecord, type OutreachItem, type Settings,
} from './segment';

const TABLE: Record<string, string> = { BTWD: 'BTWD', 'Bike Summit': 'Advocacy Summit', Dinner: 'Connect Silicon Valley' };
const COUNTED = ['Received', 'Received (Historical)', 'Pledged'];
const COMMITTED = ['Awarded', 'Pledged', 'In-kind sponsor'];

const item = (over: Partial<OutreachItem> = {}): OutreachItem => ({
  id: '1', groupTitle: '2027', kindLabel: 'Lapsed', events: [], yearsBack: null, campaignYear: null,
  companies: [], recipients: [], excluded: null, ...over,
});
const org = (id: string, over: Partial<OrgRecord> = {}): OrgRecord => ({ id, name: `Org ${id}`, doNotSolicit: false, sponsorProspect: false, ...over });
const settings = (over: Partial<Settings> = {}): Settings => ({ kind: 'Lapsed', events: [], yearsBack: 15, year: 2027, ...over });

describe('readSettings', () => {
  it('takes the year from the group title and the default Years Back', () => {
    expect(readSettings(item(), 15)).toEqual({ settings: { kind: 'Lapsed', events: [], yearsBack: 15, year: 2027 } });
  });
  it('prefers Campaign Year and Years Back when set', () => {
    const r = readSettings(item({ campaignYear: '2028', yearsBack: '3', events: ['BTWD', ' BTWD '] }), 15);
    expect(r).toEqual({ settings: { kind: 'Lapsed', events: ['BTWD'], yearsBack: 3, year: 2028 } });
  });
  it('reports every problem and builds nothing', () => {
    const r = readSettings(item({ kindLabel: null, groupTitle: 'Prospects', yearsBack: '0' }), 15);
    expect('problems' in r && r.problems).toHaveLength(3);
  });
  it('refuses a fractional Years Back and an unknown kind', () => {
    const r = readSettings(item({ kindLabel: 'Old', yearsBack: '2.5' }), 15);
    expect('problems' in r && r.problems.join(' ')).toMatch(/Segment Kind "Old".*Years Back "2.5"/);
  });
});

describe('history', () => {
  it('counts a gift by its cycle, maps the event, and notes unmapped events', () => {
    const h = emptyHistory();
    addGifts(h, [
      { orgId: 'a', date: '2019-03-01', status: 'Received', cycle: '2019 Bike Summit; 2019 Gala Night' },
      { orgId: 'b', date: '2020-05-01', status: 'Refunded', cycle: '2020 BTWD' },
      { orgId: 'c', date: '2021-05-01', status: 'Pledged', cycle: null },
    ], TABLE, COUNTED);
    expect(h.sponsorships).toEqual([
      { orgId: 'a', year: 2019, event: 'Advocacy Summit' },
      { orgId: 'a', year: 2019, event: null },
      { orgId: 'c', year: 2021, event: null },
    ]);
    expect([...h.unmapped]).toEqual([['Gala Night', 1]]);
    expect(h.inPlay.has('b|2020')).toBe(false);
  });
  it('reads pipeline year and event from the columns, else the group title', () => {
    const h = emptyHistory();
    addPipeline(h, [
      { orgIds: ['a'], stage: 'Awarded', yearText: '2025', eventText: 'BTWD', groupTitle: 'Old stuff' },
      { orgIds: ['b'], stage: 'awarded', yearText: null, eventText: null, groupTitle: '2026 Dinner' },
      { orgIds: ['c'], stage: 'Cultivation', yearText: '2027', eventText: null, groupTitle: '2027 BTWD' },
      { orgIds: [], stage: 'Awarded', yearText: '2025', eventText: null, groupTitle: null },
    ], TABLE, COMMITTED);
    expect(h.sponsorships).toEqual([
      { orgId: 'a', year: 2025, event: 'BTWD' },
      { orgId: 'b', year: 2026, event: 'Connect Silicon Valley' },
    ]);
    expect(h.inPlay.has('c|2027')).toBe(true);
  });
});

describe('chooseCompanies', () => {
  const history = () => {
    const h = emptyHistory();
    h.sponsorships.push(
      { orgId: 'current', year: 2026, event: 'BTWD' },
      { orgId: 'lapsed', year: 2022, event: 'BTWD' },
      { orgId: 'lapsedOther', year: 2022, event: 'Advocacy Summit' },
      { orgId: 'tooOld', year: 2005, event: 'BTWD' },
      { orgId: 'both', year: 2020, event: 'BTWD' },
      { orgId: 'both', year: 2026, event: 'Advocacy Summit' },
      { orgId: 'playing', year: 2023, event: 'BTWD' },
    );
    h.inPlay.add('playing|2027');
    return h;
  };
  const orgs = ['current', 'lapsed', 'lapsedOther', 'tooOld', 'both', 'playing', 'new'].map((id) => org(id));

  it('Current: sponsored last year for the events', () => {
    expect(chooseCompanies(settings({ kind: 'Current', events: ['BTWD'] }), orgs, history(), []).companies).toEqual(['current']);
  });
  it('Lapsed: sponsored in the window for the events, nothing last year, not in play', () => {
    const c = chooseCompanies(settings({ events: ['BTWD'] }), orgs, history(), []);
    expect(c.companies).toEqual(['lapsed']);
    expect(c.inPlay).toBe(1);
  });
  it('Lapsed with blank Events means any event', () => {
    expect(chooseCompanies(settings(), orgs, history(), []).companies).toEqual(['lapsed', 'lapsedOther']);
  });
  it('Prospect: ticked, no sponsorship in the window', () => {
    const list = [org('new', { sponsorProspect: true }), org('lapsed', { sponsorProspect: true }), org('tooOld', { sponsorProspect: true }), org('other')];
    expect(chooseCompanies(settings({ kind: 'Prospect' }), list, history(), []).companies).toEqual(['new', 'tooOld']);
  });
  it('leaves Do Not Solicit companies out and lists them', () => {
    const list = [org('lapsed', { doNotSolicit: true })];
    expect(chooseCompanies(settings(), list, history(), [])).toEqual({ companies: [], doNotSolicit: ['lapsed'], inPlay: 0 });
  });
  it('Hand-picked keeps Martha\'s companies, Do Not Solicit included', () => {
    const list = [org('x', { doNotSolicit: true }), org('y')];
    expect(chooseCompanies(settings({ kind: 'Hand-picked' }), list, emptyHistory(), ['x', 'y', 'x'])).toEqual({ companies: ['x', 'y'], doNotSolicit: ['x'], inPlay: 0 });
  });
});

describe('chooseRecipients', () => {
  const aff = (id: string, over: Partial<AffiliationRecord> = {}): AffiliationRecord => ({
    id, name: `Person ${id}`, orgId: 'o1', personId: `p${id}`, status: 'Current', hasWorkEmail: true, consent: 'Subscribed', ...over,
  });
  const rules = { currentLabel: 'Current', blockedConsent: ['Unsubscribed', 'Cleaned'] };
  it('keeps current contacts with a work email, and says why the rest are out', () => {
    const affs = [
      aff('1'), aff('2', { hasWorkEmail: false }), aff('3', { consent: 'Unsubscribed' }), aff('4'), aff('5', { personId: 'gone' }),
      aff('6', { status: 'Former' }), aff('7', { orgId: 'o9' }), aff('8', { orgId: 'o2', hasWorkEmail: false }),
    ];
    const dns = new Map([['p1', false], ['p2', false], ['p3', false], ['p4', true], ['p8', false]]);
    const r = chooseRecipients(['o1', 'o2', 'o3'], new Set(), affs, dns, rules);
    expect(r.recipients).toEqual(['1']);
    expect(r.excluded).toEqual([
      { affiliationId: '2', reason: 'No work email' },
      { affiliationId: '3', reason: 'Unsubscribed' },
      { affiliationId: '4', reason: 'Do Not Solicit' },
      { affiliationId: '5', reason: 'Person record not found' },
      { affiliationId: '8', reason: 'No work email' },
    ]);
    expect(r.noContact).toEqual(['o2', 'o3']);
  });
  it('emails nobody at a skipped company and does not list it as No Contact', () => {
    const r = chooseRecipients(['o1'], new Set(['o1']), [aff('1')], new Map([['p1', false]]), rules);
    expect(r).toEqual({ recipients: [], noContact: [], excluded: [] });
  });
});

describe('the overwrite check', () => {
  const now = Date.parse('2026-12-18T20:00:00Z');
  it('builds when the columns are what the last build wrote', async () => {
    const fp = await fingerprint('Lapsed', ['2', '1'], ['9']);
    const it0 = item({ companies: ['1', '2'], recipients: ['9'], excluded: `x\n\nBuild check: ${fp}` });
    expect(await overwriteDecision('Lapsed', it0, now)).toBe('build');
  });
  it('builds an empty item, and warns on hand-filled columns with no build check', async () => {
    expect(await overwriteDecision('Lapsed', item(), now)).toBe('build');
    expect(await overwriteDecision('Lapsed', item({ companies: ['1'] }), now)).toBe('warn');
    expect(await overwriteDecision('Hand-picked', item({ companies: ['1'] }), now)).toBe('build');
  });
  it('warns after a hand edit, then builds on a second press inside the window', async () => {
    const fp = await fingerprint('Lapsed', ['1'], []);
    const edited = item({ companies: ['1', '5'], excluded: `Build check: ${fp}` });
    expect(await overwriteDecision('Lapsed', edited, now)).toBe('warn');
    const asked = { ...edited, excluded: withReplaceRequest(edited.excluded, now) };
    expect(readChecks(asked.excluded)).toEqual({ fingerprint: fp, replaceRequestedAt: now });
    expect(await overwriteDecision('Lapsed', asked, now + DOUBLE_PRESS_MS - 1)).toBe('double-press');
    expect(await overwriteDecision('Lapsed', asked, now + DOUBLE_PRESS_MS)).toBe('build');
    expect(await overwriteDecision('Lapsed', asked, now + REPLACE_WINDOW_MS + 1)).toBe('warn');
  });
  it('keeps one Replace requested line', () => {
    const once = withReplaceRequest('a\nBuild check: x', 0);
    expect(withReplaceRequest(once, 1000).match(/Replace requested/g)).toHaveLength(1);
  });
});

describe('excludedText', () => {
  it('groups by reason and ends with the build check', () => {
    const text = excludedText({
      doNotSolicitCompanies: ['Zed Co', 'Acme'],
      people: [{ name: 'B', company: 'Acme', reason: 'No work email' }, { name: 'A', company: 'Acme', reason: 'No work email' }],
      unmapped: [['Gala Night', 2]],
      fingerprint: 'abc',
    });
    expect(text).toBe([
      'Do Not Solicit companies: Acme; Zed Co',
      'No work email: A (Acme); B (Acme)',
      'Event names not in the event table, counted for no event: Gala Night (2)',
      '',
      'Build check: abc',
    ].join('\n'));
  });
  it('says so when nobody was left out', () => {
    expect(excludedText({ doNotSolicitCompanies: [], people: [], unmapped: [], fingerprint: 'f' })).toBe('Nobody was left out.\n\nBuild check: f');
  });
});
