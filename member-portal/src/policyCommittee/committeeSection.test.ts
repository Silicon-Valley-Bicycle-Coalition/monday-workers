import { describe, it, expect, vi } from 'vitest';
import { loadCommitteeSection, meetingView } from './committeeSection';
import type { CommitteeMeeting, Config } from '../types';
import type { HomeData } from '../home/loadHomeData';
import { SUPPORTED_LOCALES } from '../i18n/locales';
import { t } from '../i18n/t';

const TODAY = '2027-01-10';
const CONTACT = 'contactus@example.org';
const meeting: CommitteeMeeting = { startsAt: '2027-01-27T02:00:00Z', link: 'https://meet.example.com/abc?x=1&y=2', dialIn: '408-555-0100', pin: '123 456#' };
const DETAILS = ['meet.example.com', '408-555-0100', '123 456#'];
const view = (over: Partial<CommitteeMeeting> = {}, today = TODAY) => meetingView({ ...meeting, ...over }, today, CONTACT, 'en');

describe('meetingView', () => {
  it('shows the date in Pacific time, the link, the dial-in number and the PIN', () => {
    const html = view();
    expect(html).toContain('Next meeting: Tuesday, January 26, 2027');
    expect(html).toMatch(/6:00.PM PST/);
    expect(html).toContain('href="https://meet.example.com/abc?x=1&amp;y=2"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Join by phone: 408-555-0100 · PIN: 123 456#');
    expect(html).not.toContain(CONTACT);
  });

  it('escapes what staff typed', () => {
    expect(view({ dialIn: '<b>1</b>', pin: '"2"' })).toContain('&lt;b&gt;1&lt;/b&gt; · PIN: &quot;2&quot;');
  });

  it('shows a date with no time as that calendar date', () => {
    const html = view({ startsAt: '2027-01-26' });
    expect(html).toContain('Next meeting: Tuesday, January 26, 2027<');
  });

  it('shows the meeting through the end of its own day in Pacific time, then none of it', () => {
    expect(view({}, '2027-01-26')).toContain('meet.example.com');
    const after = view({}, '2027-01-27');
    for (const detail of DETAILS) expect(after).not.toContain(detail);
    expect(after).toContain(t('en', 'pac.notPosted'));
  });

  it.each([
    ['nothing set up', null],
    ['every column blank', { startsAt: '', link: null, dialIn: '', pin: '' }],
    ['a link but no date', { ...meeting, startsAt: '' }],
    ['an unreadable date', { ...meeting, startsAt: 'soon' }],
  ])('says the next meeting is not posted, and who to ask: %s', (_name, value) => {
    const html = meetingView(value, TODAY, CONTACT, 'en');
    expect(html).toContain(t('en', 'pac.notPosted'));
    expect(html).toContain(`<a href="mailto:${CONTACT}">${CONTACT}</a>`);
    for (const detail of DETAILS) expect(html).not.toContain(detail);
  });

  it('says when the date is posted before the way to join', () => {
    const html = view({ link: null, dialIn: '', pin: '123 456#' });
    expect(html).toContain('January 26, 2027');
    expect(html).toContain(t('en', 'pac.noLink'));
    expect(html).toContain(CONTACT);
    // A PIN is no use without its number.
    expect(html).not.toContain('123 456#');
  });

  it('leaves out the contact line without an address, and the PIN line without a PIN', () => {
    expect(meetingView(null, TODAY, undefined, 'en')).not.toContain('mailto:');
    expect(view({ pin: '' })).not.toContain('PIN');
  });

  it.each(SUPPORTED_LOCALES)('renders in %s with nothing left unfilled', (locale) => {
    for (const value of [meeting, null]) {
      const html = meetingView(value, TODAY, CONTACT, locale);
      expect(html).not.toContain('{{');
      expect(html).toContain(value === null ? `mailto:${CONTACT}` : '408-555-0100');
    }
  });
});

describe('loadCommitteeSection', () => {
  const person = (status: string, tier: string, until: string) =>
    ({ person: { id: 'p', firstName: 'P', status, tier, until, since: '', memberType: '', letter: null } }) as unknown as HomeData['people'][number];
  const ACTIVE = person('Active', 'Member', '2027-12-31');
  const LAPSED = person('Lapsed', 'Member', '2026-10-31');
  const on = { policyCommittee: { boardId: 7 }, email: { replyTo: CONTACT } } as unknown as Config;
  const load = async (people: HomeData['people'], opts: { config?: Config; unavailableCount?: number; read?: () => Promise<CommitteeMeeting | null> } = {}) => {
    const committeeMeeting = vi.fn(opts.read ?? (async () => meeting));
    const section = await loadCommitteeSection(
      { people, unavailableCount: opts.unavailableCount ?? 0 },
      { config: opts.config ?? on, now: () => new Date(`${TODAY}T20:00:00Z`), committeeMeeting },
      'en'
    );
    return { section, committeeMeeting };
  };

  it('reads the meeting for a current member, alone or in a household', async () => {
    for (const people of [[ACTIVE], [LAPSED, ACTIVE]]) {
      const { section } = await load(people);
      expect(section?.audience).toBe('members');
      expect(section?.html).toContain('meet.example.com');
    }
  });

  it('never reads the meeting when nobody in the session is a current member', async () => {
    const { section, committeeMeeting } = await load([LAPSED, person('Pending', '', ''), person('', '', '')]);
    expect(section?.audience).toBe('others');
    expect(section?.html).toContain(t('en', 'pac.membersOnly').replaceAll("'", '&#39;'));
    expect(committeeMeeting).not.toHaveBeenCalled();
  });

  it('shows nothing when the record that failed to load could be the member, with no people, or with the feature off', async () => {
    const results = [await load([LAPSED], { unavailableCount: 1 }), await load([]), await load([ACTIVE], { config: { email: {} } as unknown as Config })];
    for (const { section, committeeMeeting } of results) {
      expect(section).toBeNull();
      expect(committeeMeeting).not.toHaveBeenCalled();
    }
  });

  it('says so when the read fails, and keeps the page', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { section } = await load([ACTIVE], { read: async () => Promise.reject(new Error('monday: 500')) });
    expect(section).toEqual({ audience: 'members', html: expect.stringContaining(t('en', 'pac.loadFailed')) });
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});
