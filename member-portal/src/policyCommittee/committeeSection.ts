// The Policy Advisory Committee section on the Benefits tab. Its meetings are open to current
// members only, so the date, link, dial-in number and PIN are read, and put in the page, only when
// someone in the session is a current member. Everyone else signed in gets one line saying so.
// Staff keep the details on one item of a private Monday board (config policyCommittee); none of
// them is ever in this repository, a log line or an error message.
import type { AppDeps } from '../routes';
import type { CommitteeMeeting } from '../types';
import type { HomeData } from '../home/loadHomeData';
import { isCurrentMember } from '../home/homeState';
import { ORG_TIME_ZONE, todayInLosAngeles } from '../dates';
import type { Locale } from '../i18n/locales';
import { t } from '../i18n/t';
import { errorText } from '../logSafe';
import { escapeHtml } from '../views';

export interface CommitteeSection {
  // Whether the section holds the meeting (current members) or only says who can attend.
  audience: 'members' | 'others';
  html: string;
}

type SectionDeps = Pick<AppDeps, 'config' | 'now' | 'committeeMeeting'>;

function section(locale: Locale, body: string): string {
  return `<section id="policy-committee"><h2>${escapeHtml(t(locale, 'pac.heading'))}</h2>${body}</section>`;
}

const paragraph = (text: string): string => `<p>${escapeHtml(text)}</p>`;

// "To ask for the details, write to contactus@…", with the address linked. '' without an address.
function contactLine(email: string | undefined, locale: Locale): string {
  if (email === undefined || email.trim() === '') return '';
  const address = escapeHtml(email.trim());
  return paragraph(t(locale, 'pac.contact', { email: email.trim() })).replace(address, () => `<a href="mailto:${address}">${address}</a>`);
}

// The meeting's calendar date in SVBC's time zone, or '' when there is none.
function meetingDay(startsAt: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(startsAt)) return startsAt;
  const start = new Date(startsAt);
  return startsAt === '' || Number.isNaN(start.getTime()) ? '' : todayInLosAngeles(start);
}

// "Tuesday, January 26, 2027 at 6:00 PM PST", in the reader's language and SVBC's time zone. A date
// with no time stays a calendar date.
function formatWhen(startsAt: string, locale: Locale): string {
  const day = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' } as const;
  if (/^\d{4}-\d{2}-\d{2}$/.test(startsAt)) {
    return new Intl.DateTimeFormat(locale, { ...day, timeZone: 'UTC' }).format(new Date(`${startsAt}T00:00:00Z`));
  }
  return new Intl.DateTimeFormat(locale, { ...day, hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: ORG_TIME_ZONE }).format(new Date(startsAt));
}

// A meeting shows through the end of its day. With no date, or one already past, the page says the
// next one isn't posted: a link left over from the last meeting is not shown.
export function meetingView(meeting: CommitteeMeeting | null, today: string, contactEmail: string | undefined, locale: Locale): string {
  const intro = paragraph(t(locale, 'pac.intro'));
  const day = meeting === null ? '' : meetingDay(meeting.startsAt);
  if (meeting === null || day === '' || day < today) {
    return section(locale, `${intro}${paragraph(t(locale, 'pac.notPosted'))}${contactLine(contactEmail, locale)}`);
  }
  const when = `<p><strong>${escapeHtml(t(locale, 'pac.nextMeeting', { when: formatWhen(meeting.startsAt, locale) }))}</strong></p>`;
  const join: string[] = [];
  if (meeting.link !== null) {
    join.push(`<p><a href="${escapeHtml(meeting.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t(locale, 'pac.joinLink'))}</a></p>`);
  }
  if (meeting.dialIn !== '') {
    const pin = meeting.pin === '' ? '' : ` · ${escapeHtml(t(locale, 'pac.pin', { pin: meeting.pin }))}`;
    join.push(`<p>${escapeHtml(t(locale, 'pac.dialIn', { number: meeting.dialIn }))}${pin}</p>`);
  }
  if (join.length === 0) join.push(paragraph(t(locale, 'pac.noLink')), contactLine(contactEmail, locale));
  return section(locale, `${intro}${when}${join.join('')}`);
}

// null hides the section: the feature isn't in config, or no person loaded to check. Never rejects:
// a failed read costs this section its details, not the tab.
export async function loadCommitteeSection(home: Pick<HomeData, 'people' | 'unavailableCount'>, deps: SectionDeps, locale: Locale): Promise<CommitteeSection | null> {
  if (deps.config.policyCommittee === undefined || home.people.length === 0) return null;
  const today = todayInLosAngeles(deps.now());
  if (!home.people.some((entry) => isCurrentMember(entry.person, today))) {
    // Someone in the session didn't load and may be the member: say nothing rather than guess.
    return home.unavailableCount > 0 ? null : { audience: 'others', html: section(locale, paragraph(t(locale, 'pac.membersOnly'))) };
  }
  try {
    const meeting = deps.committeeMeeting === undefined ? null : await deps.committeeMeeting();
    return { audience: 'members', html: meetingView(meeting, today, deps.config.email.replyTo, locale) };
  } catch (err) {
    console.error(`member-portal policy committee read failed: ${errorText(err)}`);
    return { audience: 'members', html: section(locale, paragraph(t(locale, 'pac.loadFailed'))) };
  }
}
