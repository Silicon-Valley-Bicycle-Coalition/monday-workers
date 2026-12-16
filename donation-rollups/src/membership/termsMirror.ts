// Mirror one owner's membership runs (D1 membership_runs) onto the Membership Terms board, one item
// per run (plan "Membership on any date", board-only way). D1 is the record; the board is what staff
// filter by date and export. Each item also carries the person's name and voter email, copied from
// People when the owner is recomputed, so a change on People shows here after the next recompute. A run
// whose board item already holds what it should costs nothing; a removed run's item is archived.
//
// Failure model: a write that fails is left unmirrored (mirrored_hash stays NULL) and logged, and
// the next recompute of the owner tries again. It never fails the recompute: People is already
// written by then. Rate limits are the exception and propagate, so the queue backs off as usual.
import type { MembershipRunsStore, StoredRun } from '../db/membershipRuns';
import type { DonationRollupsMondayClient } from '../monday/client';
import { MondayRateLimitError } from '../monday/client';
import { AmbiguousWriteError } from '../monday/graphql';
import type { MembershipTermsConfig } from '../types';
import type { PersonContact } from './derive';
import { errorText } from '../logSafe';

// Production's most is 7 runs for one person (Dec 2026), so this only bounds a surprise.
export const MAX_TERM_BOARD_WRITES_PER_RECOMPUTE = 10;

export const runKey = (ownerItemId: string, start: string): string => `${ownerItemId}:${start}`;

// Covers until for a Lifetime run: later than any date staff will filter on, so "Start on or
// before D and Covers until on or after D" finds Lifetime members with no OR group.
export const MEMBERSHIP_TERMS_LIFETIME_END = '2999-12-31';

// The address Election Runner gets: Personal Email, else Household Email (the rule staff used for
// the Nov 16, 2026 list).
export const voterEmail = (contact: PersonContact | null): string =>
  contact === null ? '' : (contact.personalEmail || contact.householdEmail).trim();

const emailValue = (email: string): unknown => (email === '' ? null : { email, text: email });
const textValue = (text: string): unknown => (text === '' ? null : text);

// The item name is the person's own name (People's item name), so the "Members on a date" view
// exports straight into Election Runner's first column, `name`. The board column titles carry the
// rest of its header (voter_identifier, voter_key, email, vote_weight). Run key tells runs apart.
export const termItemName = (ownerName: string, ownerItemId: string, start: string): string =>
  ownerName.trim() || runKey(ownerItemId, start);

export function termItemValues(
  run: StoredRun, ownerName: string, cfg: MembershipTermsConfig, contact: PersonContact | null,
): { name: string; values: Record<string, unknown> } {
  const c = cfg.columns;
  return {
    name: termItemName(ownerName, run.ownerItemId, run.start),
    values: {
      [c.person]: { item_ids: [Number(run.ownerItemId)] },
      [c.start]: { date: run.start },
      [c.end]: run.end === null ? null : { date: run.end },
      [c.coversUntil]: { date: run.end ?? MEMBERSHIP_TERMS_LIFETIME_END },
      [c.kind]: { label: cfg.kindLabels[run.kind] },
      [c.activities]: String(run.activities),
      [c.runKey]: runKey(run.ownerItemId, run.start),
      [c.firstName]: textValue(contact?.firstName.trim() ?? ''),
      [c.lastName]: textValue(contact?.lastName.trim() ?? ''),
      [c.voterEmail]: emailValue(voterEmail(contact)),
    },
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface MirrorResult { writes: number; failed: number; pending: number }

export async function mirrorOwnerRuns(
  store: MembershipRunsStore, client: DonationRollupsMondayClient, cfg: MembershipTermsConfig,
  ownerItemId: string, ownerName: string, contact: PersonContact | null,
): Promise<MirrorResult> {
  const result: MirrorResult = { writes: 0, failed: 0, pending: 0 };
  for (const run of await store.forOwner(ownerItemId)) {
    if (result.writes >= MAX_TERM_BOARD_WRITES_PER_RECOMPUTE) { result.pending++; continue; }
    try {
      if (run.removed) {
        if (run.termItemId !== null) { await client.archiveItem(run.termItemId); result.writes++; }
        await store.forget(ownerItemId, run.start);
        continue;
      }
      const { name, values } = termItemValues(run, ownerName, cfg, contact);
      const hash = await sha256Hex(JSON.stringify({ name, values }));
      if (run.termItemId !== null && run.mirroredHash === hash) continue;
      let itemId = run.termItemId;
      if (itemId === null) {
        itemId = await createOnce(client, cfg, name, values, runKey(ownerItemId, run.start));
      } else {
        await client.changeColumnValues(cfg.boardId, itemId, { name, ...values });
      }
      result.writes++;
      await store.markMirrored(ownerItemId, run.start, itemId, hash);
    } catch (err) {
      if (err instanceof MondayRateLimitError) throw err;
      result.failed++;
      console.warn(`donation-rollups: Membership Terms item for owner ${ownerItemId} run ${run.start} not written: ${errorText(err)}`);
    }
  }
  if (result.pending > 0) {
    console.log(`donation-rollups: owner ${ownerItemId} has ${result.pending} more Membership Terms writes pending; continuing on the next recompute`);
  }
  return result;
}

// A create whose response was lost may have committed: look for the run key before trusting that
// it didn't, so a retry never leaves two items for one run.
async function createOnce(
  client: DonationRollupsMondayClient, cfg: MembershipTermsConfig, name: string, values: Record<string, unknown>, key: string,
): Promise<string> {
  try {
    // A new item has nothing to clear, so a Lifetime run's empty End is left out.
    return await client.createItem(cfg.boardId, name, Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)));
  } catch (err) {
    if (!(err instanceof AmbiguousWriteError)) throw err;
    const found = await client.findItemIdsByColumnText(cfg.boardId, cfg.columns.runKey, key);
    if (found.length > 0) return found[0]!;
    throw err;
  }
}
