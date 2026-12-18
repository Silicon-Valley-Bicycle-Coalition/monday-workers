// The Build list rules, pure: no Monday calls, so every rule is tested on plain data.
// Design: docs/superpowers/specs/2026-11-09-sponsor-outreach-board-design.md (Definitions,
// Recipients, Board).
//
// Y is the campaign year. A "sponsorship" is a received or pledged sponsorship gift (its
// Sponsorship Cycle says which year and event) or a pipeline item at a committed stage.
//   Current:  sponsored in Y−1 for one of the segment's events (blank Events = any event).
//   Lapsed:   sponsored in [Y−1−YearsBack, Y−2] for the events, nothing in Y−1 for any event, and
//             not already in play for Y.
//   Prospect: Sponsor Prospect ticked, no sponsorship in [Y−1−YearsBack, Y−1] for any event, and
//             not already in play for Y.
//   Hand-picked: Companies stay as Martha set them.
// "In play for Y": any pipeline item for Y at any stage, or a counted gift whose cycle or date is Y.
import { mapEvent, parseCycle, parseCycles } from '../../scripts/lib/sponsor-cycles.mjs';

export const SEGMENT_KINDS = ['Current', 'Lapsed', 'Prospect', 'Hand-picked'] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];

// ── Settings ─────────────────────────────────────────────────────────────────────────────────

export interface OutreachItem {
  id: string;
  groupTitle: string | null;
  kindLabel: string | null;
  events: string[];
  yearsBack: string | null; // raw number text
  campaignYear: string | null; // raw number text
  companies: string[];
  recipients: string[];
  excluded: string | null;
}

export interface Settings { kind: SegmentKind; events: string[]; yearsBack: number; year: number }

const MAX_YEARS_BACK = 50;

/** The item's settings, or the problems to tell Martha about. Nothing is built from a bad setting. */
export function readSettings(item: OutreachItem, defaultYearsBack: number): { settings: Settings } | { problems: string[] } {
  const problems: string[] = [];
  const kind = SEGMENT_KINDS.find((k) => k === item.kindLabel?.trim());
  if (kind === undefined) problems.push(item.kindLabel ? `Segment Kind "${item.kindLabel}" isn't one I know.` : 'Segment Kind is empty.');

  let year: number | null = null;
  if (item.campaignYear !== null && item.campaignYear.trim() !== '') {
    const n = Number(item.campaignYear);
    if (Number.isInteger(n) && n >= 2000 && n <= 2100) year = n;
    else problems.push(`Campaign Year "${item.campaignYear}" isn't a year.`);
  } else {
    const fromGroup = /^\s*(\d{4})\b/.exec(item.groupTitle ?? '');
    if (fromGroup) year = Number(fromGroup[1]);
    else problems.push('Campaign Year is empty, and the group title doesn\'t start with a year.');
  }

  let yearsBack = defaultYearsBack;
  if (item.yearsBack !== null && item.yearsBack.trim() !== '') {
    const n = Number(item.yearsBack);
    if (Number.isInteger(n) && n >= 1 && n <= MAX_YEARS_BACK) yearsBack = n;
    else problems.push(`Years Back "${item.yearsBack}" must be a whole number from 1 to ${MAX_YEARS_BACK}.`);
  }

  if (problems.length > 0 || kind === undefined || year === null) return { problems };
  return { settings: { kind, events: [...new Set(item.events.map((e) => e.trim()).filter(Boolean))], yearsBack, year } };
}

// ── History ──────────────────────────────────────────────────────────────────────────────────

export interface Sponsorship { orgId: string; year: number; event: string | null }

export interface History {
  sponsorships: Sponsorship[];
  inPlay: Set<string>; // `${orgId}|${year}`
  unmapped: Map<string, number>; // event text no table entry matches → count
}

export const emptyHistory = (): History => ({ sponsorships: [], inPlay: new Set(), unmapped: new Map() });
const playKey = (orgId: string, year: number) => `${orgId}|${year}`;

export interface GiftRecord { orgId: string; date: string; status: string; cycle: string | null }

const yearOf = (date: string): number | null => {
  const m = /^(\d{4})-/.exec(date);
  return m ? Number(m[1]) : null;
};

/** Adds received or pledged sponsorship gifts. A gift with no cycle counts for its date's year and no event. */
export function addGifts(h: History, gifts: GiftRecord[], table: Record<string, string>, countedStatuses: readonly string[]): void {
  const counted = new Set(countedStatuses);
  for (const g of gifts) {
    if (!counted.has(g.status)) continue;
    const dateYear = yearOf(g.date);
    if (dateYear !== null) h.inPlay.add(playKey(g.orgId, dateYear));
    const cycles = parseCycles(g.cycle);
    if (cycles.length === 0) {
      if (dateYear !== null) h.sponsorships.push({ orgId: g.orgId, year: dateYear, event: null });
      continue;
    }
    for (const c of cycles) {
      h.inPlay.add(playKey(g.orgId, c.year));
      const event = mapEvent(c.event, table);
      if (event === null) h.unmapped.set(c.event, (h.unmapped.get(c.event) ?? 0) + 1);
      h.sponsorships.push({ orgId: g.orgId, year: c.year, event });
    }
  }
}

export interface PipelineRecord { orgIds: string[]; stage: string | null; yearText: string | null; eventText: string | null; groupTitle: string | null }

/**
 * Adds pipeline items. The year is the Year column, else the group title's year ("2027 BTWD"); the
 * event is the Event column, else the group title's event, both through the event table.
 */
export function addPipeline(h: History, items: PipelineRecord[], table: Record<string, string>, committedStages: readonly string[]): void {
  const committed = new Set(committedStages.map((s) => s.trim().toLowerCase()));
  for (const item of items) {
    if (item.orgIds.length === 0) continue;
    const group = parseCycle(item.groupTitle);
    const year = /^\s*\d{4}\s*$/.test(item.yearText ?? '') ? Number(item.yearText) : (group?.year ?? null);
    if (year === null) continue;
    const event = (item.eventText ? mapEvent(item.eventText, table) : null) ?? (group ? mapEvent(group.event, table) : null);
    const isCommitted = committed.has((item.stage ?? '').trim().toLowerCase());
    for (const orgId of item.orgIds) {
      h.inPlay.add(playKey(orgId, year));
      if (isCommitted) h.sponsorships.push({ orgId, year, event });
    }
  }
}

// ── Companies ────────────────────────────────────────────────────────────────────────────────

export interface OrgRecord { id: string; name: string; doNotSolicit: boolean; sponsorProspect: boolean }

export interface CompanyChoice {
  companies: string[]; // goes to Companies (Hand-picked: unchanged)
  doNotSolicit: string[]; // left out of Companies (Hand-picked: kept in Companies but given no recipients)
  inPlay: number; // would have qualified but already in play for Y (count only)
}

export function chooseCompanies(settings: Settings, orgs: OrgRecord[], h: History, handPicked: string[]): CompanyChoice {
  const byId = new Map(orgs.map((o) => [o.id, o]));
  if (settings.kind === 'Hand-picked') {
    const ids = [...new Set(handPicked)];
    return { companies: ids, doNotSolicit: ids.filter((id) => byId.get(id)?.doNotSolicit === true), inPlay: 0 };
  }
  const { year: Y, yearsBack } = settings;
  const wanted = new Set(settings.events);
  const matches = (s: Sponsorship) => wanted.size === 0 || (s.event !== null && wanted.has(s.event));
  const byOrg = new Map<string, Sponsorship[]>();
  for (const s of h.sponsorships) byOrg.set(s.orgId, [...(byOrg.get(s.orgId) ?? []), s]);
  const first = Y - 1 - yearsBack;

  const companies: string[] = [];
  const doNotSolicit: string[] = [];
  let inPlay = 0;
  for (const org of orgs) {
    const list = byOrg.get(org.id) ?? [];
    let qualifies: boolean;
    let needsFreshYear = false;
    switch (settings.kind) {
      case 'Current':
        qualifies = list.some((s) => s.year === Y - 1 && matches(s));
        break;
      case 'Lapsed':
        qualifies = list.some((s) => s.year >= first && s.year <= Y - 2 && matches(s)) && !list.some((s) => s.year === Y - 1);
        needsFreshYear = true;
        break;
      case 'Prospect':
        qualifies = org.sponsorProspect && !list.some((s) => s.year >= first && s.year <= Y - 1);
        needsFreshYear = true;
        break;
    }
    if (!qualifies) continue;
    if (needsFreshYear && h.inPlay.has(playKey(org.id, Y))) {
      inPlay++;
      continue;
    }
    if (org.doNotSolicit) doNotSolicit.push(org.id);
    else companies.push(org.id);
  }
  return { companies, doNotSolicit, inPlay };
}

// ── Recipients ───────────────────────────────────────────────────────────────────────────────

// Affiliations with Sponsor Contact ticked.
export interface AffiliationRecord {
  id: string;
  name: string;
  orgId: string | null;
  personId: string | null;
  status: string | null;
  hasWorkEmail: boolean;
  consent: string | null;
}

export type ExclusionReason = 'Do Not Solicit' | 'No work email' | 'Person record not found' | string;

export interface RecipientChoice {
  recipients: string[];
  noContact: string[]; // companies with nobody to email
  excluded: { affiliationId: string; reason: ExclusionReason }[];
}

export interface RecipientRules { currentLabel: string; blockedConsent: readonly string[] }

/**
 * Sponsor contacts at the given companies. Fails closed: an affiliation whose person record
 * wasn't found (deleted, or on a board this Worker doesn't know) is left out.
 */
export function chooseRecipients(
  companies: string[],
  skipCompanies: ReadonlySet<string>,
  affiliations: AffiliationRecord[],
  personDoNotSolicit: ReadonlyMap<string, boolean>,
  rules: RecipientRules,
): RecipientChoice {
  const blocked = new Set(rules.blockedConsent.map((c) => c.toLowerCase()));
  const companySet = new Set(companies);
  const reached = new Set<string>();
  const recipients: string[] = [];
  const excluded: RecipientChoice['excluded'] = [];
  for (const a of affiliations) {
    if (a.orgId === null || !companySet.has(a.orgId) || skipCompanies.has(a.orgId)) continue;
    if ((a.status ?? '').trim() !== rules.currentLabel) continue;
    let reason: ExclusionReason | null = null;
    if (!a.hasWorkEmail) reason = 'No work email';
    else if (a.consent !== null && blocked.has(a.consent.trim().toLowerCase())) reason = a.consent.trim();
    else if (a.personId === null || !personDoNotSolicit.has(a.personId)) reason = 'Person record not found';
    else if (personDoNotSolicit.get(a.personId) === true) reason = 'Do Not Solicit';
    if (reason !== null) {
      excluded.push({ affiliationId: a.id, reason });
      continue;
    }
    recipients.push(a.id);
    reached.add(a.orgId);
  }
  const noContact = companies.filter((id) => !skipCompanies.has(id) && !reached.has(id));
  return { recipients, noContact, excluded };
}

// ── Excluded text, the build check, and the overwrite warning ───────────────────────────────

const CHECK_PREFIX = 'Build check: ';
const REPLACE_PREFIX = 'Replace requested: ';
export const REPLACE_WINDOW_MS = 15 * 60 * 1000;
// A second press this soon after the warning is a double click, not a decision to replace.
export const DOUBLE_PRESS_MS = 20 * 1000;

/** Fingerprint of what Build list wrote. Hand-picked counts only Recipients: Companies are Martha's. */
export async function fingerprint(kind: SegmentKind, companies: string[], recipients: string[]): Promise<string> {
  const ids = (xs: string[]) => [...new Set(xs)].sort().join(',');
  const text = `${kind === 'Hand-picked' ? '' : ids(companies)}|${ids(recipients)}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function readChecks(excluded: string | null): { fingerprint: string | null; replaceRequestedAt: number | null } {
  let fp: string | null = null;
  let at: number | null = null;
  for (const line of (excluded ?? '').split('\n')) {
    const t = line.trim();
    if (t.startsWith(CHECK_PREFIX)) fp = t.slice(CHECK_PREFIX.length).trim() || null;
    if (t.startsWith(REPLACE_PREFIX)) {
      const ms = Date.parse(t.slice(REPLACE_PREFIX.length).trim());
      at = Number.isNaN(ms) ? null : ms;
    }
  }
  return { fingerprint: fp, replaceRequestedAt: at };
}

export type OverwriteDecision = 'build' | 'warn' | 'double-press';

/** Whether Build list may overwrite Companies/Recipients, given what the item holds now. */
export async function overwriteDecision(kind: SegmentKind, item: OutreachItem, now: number): Promise<OverwriteDecision> {
  const stored = readChecks(item.excluded);
  const hasContent = kind === 'Hand-picked' ? item.recipients.length > 0 : item.companies.length + item.recipients.length > 0;
  const edited = stored.fingerprint === null ? hasContent : stored.fingerprint !== (await fingerprint(kind, item.companies, item.recipients));
  if (!edited) return 'build';
  if (stored.replaceRequestedAt !== null) {
    const age = now - stored.replaceRequestedAt;
    if (age >= 0 && age < DOUBLE_PRESS_MS) return 'double-press';
    if (age >= 0 && age <= REPLACE_WINDOW_MS) return 'build';
  }
  return 'warn';
}

/** The Excluded text with a fresh Replace requested line, everything else kept. */
export function withReplaceRequest(excluded: string | null, now: number): string {
  const kept = (excluded ?? '').split('\n').filter((l) => !l.trim().startsWith(REPLACE_PREFIX));
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  return [...kept, `${REPLACE_PREFIX}${new Date(now).toISOString()}`].join('\n');
}

export interface ExcludedParts {
  doNotSolicitCompanies: string[]; // names
  people: { name: string; company: string; reason: string }[];
  unmapped: [string, number][];
  fingerprint: string;
}

/** The 🔒 Excluded text: who was left out and why, by reason, then the build check line. */
export function excludedText(p: ExcludedParts): string {
  const lines: string[] = [];
  const byName = (a: string, b: string) => a.localeCompare(b);
  if (p.doNotSolicitCompanies.length > 0) lines.push(`Do Not Solicit companies: ${[...p.doNotSolicitCompanies].sort(byName).join('; ')}`);
  const reasons = new Map<string, string[]>();
  for (const x of p.people) reasons.set(x.reason, [...(reasons.get(x.reason) ?? []), `${x.name} (${x.company})`]);
  for (const reason of [...reasons.keys()].sort(byName)) lines.push(`${reason}: ${reasons.get(reason)!.sort(byName).join('; ')}`);
  if (p.unmapped.length > 0) {
    const list = [...p.unmapped].sort((a, b) => byName(a[0], b[0])).map(([text, n]) => `${text} (${n})`).join('; ');
    lines.push(`Event names not in the event table, counted for no event: ${list}`);
  }
  if (lines.length === 0) lines.push('Nobody was left out.');
  lines.push('', `${CHECK_PREFIX}${p.fingerprint}`);
  return lines.join('\n');
}
