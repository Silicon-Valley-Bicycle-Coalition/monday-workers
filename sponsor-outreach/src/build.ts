// One Build list press, from queue message to the item's columns. The rules live in segment.ts;
// this file reads what they need, writes what they decide, and tells Martha on the item.
// Logs carry counts and ids only: never a name, an email or a company.
import { ledgerGifts } from '../../scripts/lib/sponsor-cycles.mjs';
import type { OutreachConfig } from './config';
import { AmbiguousWriteError, type OutreachMondayClient } from './monday/client';
import {
  addGifts, addPipeline, chooseCompanies, chooseRecipients, emptyHistory, excludedText, fingerprint,
  overwriteDecision, readSettings, withReplaceRequest, type GiftRecord,
} from './segment';

export type BuildOutcome =
  | { kind: 'not-found' | 'wrong-board' | 'invalid' | 'double-press' | 'warned' }
  | { kind: 'built'; companies: number; recipients: number; noContact: number; excluded: number; inPlay: number; unmapped: number };

export interface BuildDeps {
  cfg: OutreachConfig;
  client: OutreachMondayClient;
  // false in dry-run: read and decide everything, write nothing, log the counts.
  write: boolean;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

const defaultLog = (line: Record<string, unknown>): void => console.log(JSON.stringify({ worker: 'sponsor-outreach', ...line }));

/** Today's date in SVBC's time zone, as Monday's date column wants it. */
export function laDate(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

export async function buildList(itemId: string, deps: BuildDeps): Promise<BuildOutcome> {
  const { cfg, client, write } = deps;
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? defaultLog;

  // An update is not idempotent: if Monday may already have it, don't let the message retry
  // into a second copy. Everything else Build list writes is safe to repeat.
  const tell = async (body: string): Promise<void> => {
    if (!write) return;
    try {
      await client.postUpdate(itemId, body);
    } catch (error) {
      if (!(error instanceof AmbiguousWriteError)) throw error;
      log({ event: 'build-update-ambiguous', itemId });
    }
  };

  const found = await client.readOutreachItem(itemId);
  if (found === null) {
    log({ event: 'build-refused', itemId, reason: 'not-found' });
    return { kind: 'not-found' };
  }
  if (found.boardId !== cfg.outreach.boardId) {
    log({ event: 'build-refused', itemId, reason: 'wrong-board' });
    return { kind: 'wrong-board' };
  }
  const { item } = found;

  const read = readSettings(item, cfg.outreach.defaultYearsBack);
  if ('problems' in read) {
    log({ event: 'build-invalid', itemId, problems: read.problems.length, write });
    await tell(`Build list didn't run, so nothing changed:\n${read.problems.map((p) => `• ${p}`).join('\n')}`);
    return { kind: 'invalid' };
  }
  const { settings } = read;

  const decision = await overwriteDecision(settings.kind, item, now);
  if (decision === 'double-press') {
    log({ event: 'build-double-press', itemId });
    return { kind: 'double-press' };
  }
  if (decision === 'warn') {
    log({ event: 'build-warned', itemId, write });
    if (write) await client.writeExcluded(itemId, withReplaceRequest(item.excluded, now));
    await tell(
      'Someone changed this list by hand since the last Build list, so I left it alone. '
      + 'To replace it with a fresh list, press Build list again within 15 minutes.',
    );
    return { kind: 'warned' };
  }

  const orgs = await client.listOrganizations();
  const history = emptyHistory();
  if (settings.kind !== 'Hand-picked') {
    const ledgers = orgs.map((org) => ({ org, gifts: ledgerGifts(org.ledgerJson, cfg.donations.giftTypes) }));
    const cycles = await client.donationCycles(ledgers.flatMap((l) => l.gifts.map((g) => g.itemId)));
    const gifts: GiftRecord[] = ledgers.flatMap(({ org, gifts: list }) =>
      list.map((g) => ({ orgId: org.id, date: g.date, status: g.status, cycle: cycles.get(g.itemId) ?? null })));
    addGifts(history, gifts, cfg.eventNames, cfg.donations.countedStatuses);
    for (const board of cfg.pipelines) addPipeline(history, await client.listPipeline(board), cfg.eventNames, cfg.committedStages);
  }

  const choice = chooseCompanies(settings, orgs, history, item.companies);
  // Hand-picked keeps a Do Not Solicit company in Companies (Martha chose it) but emails nobody there.
  const skip = new Set(settings.kind === 'Hand-picked' ? choice.doNotSolicit : []);

  const contacts = await client.listSponsorContacts();
  const companySet = new Set(choice.companies);
  const personIds = contacts
    .filter((a) => a.orgId !== null && companySet.has(a.orgId) && !skip.has(a.orgId) && a.personId !== null)
    .map((a) => a.personId!);
  const dns = personIds.length > 0 ? await client.personDoNotSolicit(personIds) : new Map<string, boolean>();
  const rules = { currentLabel: cfg.affiliations.currentLabel, blockedConsent: cfg.affiliations.blockedConsent };
  const picked = chooseRecipients(choice.companies, skip, contacts, dns, rules);

  const orgName = new Map(orgs.map((o) => [o.id, o.name]));
  const contactById = new Map(contacts.map((a) => [a.id, a]));
  const companiesWritten = settings.kind === 'Hand-picked' ? item.companies : choice.companies;
  const fp = await fingerprint(settings.kind, companiesWritten, picked.recipients);
  const excluded = excludedText({
    doNotSolicitCompanies: choice.doNotSolicit.map((id) => orgName.get(id) ?? `item ${id}`),
    people: picked.excluded.map(({ affiliationId, reason }) => {
      const a = contactById.get(affiliationId);
      return { name: a?.name ?? `item ${affiliationId}`, company: orgName.get(a?.orgId ?? '') ?? 'unknown company', reason };
    }),
    unmapped: [...history.unmapped.entries()],
    fingerprint: fp,
  });

  const outcome = {
    kind: 'built' as const,
    companies: companiesWritten.length,
    recipients: picked.recipients.length,
    noContact: picked.noContact.length,
    excluded: picked.excluded.length + choice.doNotSolicit.length,
    inPlay: choice.inPlay,
    unmapped: history.unmapped.size,
  };
  log({ event: 'build-done', itemId, segmentKind: settings.kind, year: settings.year, write, ...outcome });

  if (write) {
    await client.writeBuild(itemId, {
      ...(settings.kind === 'Hand-picked' ? {} : { companies: choice.companies }),
      recipients: picked.recipients,
      noContact: picked.noContact,
      excluded,
      built: laDate(now),
    });
  }
  const lines = [
    `Build list for ${settings.year}: ${outcome.companies} ${outcome.companies === 1 ? 'company' : 'companies'}, ${outcome.recipients} ${outcome.recipients === 1 ? 'recipient' : 'recipients'}.`,
  ];
  if (outcome.noContact > 0) lines.push(`${outcome.noContact} with no sponsor contact to email are in No Contact.`);
  if (outcome.excluded > 0) lines.push(`${outcome.excluded} left out are listed in Excluded with the reason.`);
  if (outcome.inPlay > 0) lines.push(`${outcome.inPlay} skipped because they already have a ${settings.year} sponsorship or pipeline item.`);
  if (outcome.unmapped > 0) lines.push('Some past event names aren\'t in the event table yet; Excluded lists them.');
  await tell(lines.join('\n'));
  return outcome;
}
