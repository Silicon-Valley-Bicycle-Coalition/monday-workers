import type { DtdSyncConfig } from '../config';
import type { DtdDonation } from '../dtd/types';
import type { DonationItem, DtdMondayClient, PersonItem } from '../monday/client';
import { confirmExport, getExport, type ExportRow } from '../db/pushes';
import { emailHash } from '../hash';
import { getRecord, upsertRecord, type StoredRecord } from '../db/records';
import { matchStatusLabel } from '../mapping/status';
import { logItemFailure } from '../logSafe';
import { isMondayOutage } from '../monday/outage';

export interface ApplyDeps {
  monday: DtdMondayClient;
  db: D1Database;
  config: DtdSyncConfig;
}

export interface ApplyResult {
  /** Records in the file. */
  rows: number;
  /** Donations written to Monday (Match Status and the like, or Sent to DTD). */
  written: number;
  /** Records that needed no Monday write: identical to what is stored, or the gift is already Matched. */
  unchanged: number;
  /** Exported gifts DTD's file confirmed this run. */
  confirmed: number;
  /** Records with no gift to land on yet (or a Monday failure part-way); stored and retried with the next file. */
  unresolved: number;
  /** Records whose gift resolved but whose donor is not on People, so ownership is unprovable. */
  notOnPeople: number;
  /** `monday-<id>` records that resolved but failed the ownership check (a forged or mistyped record). */
  ownMismatch: number;
  /** The Monday item ids (never emails) of those `monday-<id>` records, for the Needs review note. */
  ownMismatchIds: string[];
}

const MONDAY_PREFIX = 'monday-';
const MATCHED = 'Matched';
const AMOUNT_TOLERANCE = 0.01;

function toISO(value: string | null): string | null {
  if (value === null) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function str(value: string | number | null): string | null {
  return value === null || value === '' ? null : String(value);
}

interface Resolved { item: DonationItem; exported: ExportRow | null }

/**
 * The Monday Donations item a DTD record claims, or null while it can't be found. A `monday-<id>`
 * identifier counts only when this Worker exported that item: DTD's export carries whatever was
 * registered under that identifier, so anyone able to register a record can choose it.
 */
async function resolve(deps: ApplyDeps, identifier: string, source: string | null): Promise<Resolved | null> {
  const { monday, db } = deps;
  if (identifier.startsWith(MONDAY_PREFIX)) {
    const id = identifier.slice(MONDAY_PREFIX.length);
    const exported = await getExport(db, id);
    // An empty firstExportedAt is an API-era ledger row (sent or failed), not a file export.
    if (exported === null || exported.firstExportedAt === '') return null;
    const item = await monday.getDonation(id);
    return item ? { item, exported } : null;
  }
  const item = source === null ? await monday.findDonationByFunraiseId(identifier) : await monday.findDonationBySalesforceId(identifier);
  return item ? { item, exported: null } : null;
}

type Owner = { kind: 'ok'; person: PersonItem } | { kind: 'notOnPeople' } | { kind: 'mismatch' };

/**
 * Whether the DTD record provably belongs to this item: its donor email is the item's donor's
 * People (personal or household) email, and its amount, when both sides have one, is within 1%.
 * Returns the donor so the caller needn't fetch it again.
 */
async function ownedBy(deps: ApplyDeps, item: DonationItem, hash: string | null, amount: number | null): Promise<Owner> {
  if (item.donorItemId === null) return { kind: 'notOnPeople' };
  const [person] = await deps.monday.getPeople([item.donorItemId]);
  if (!person) return { kind: 'notOnPeople' };
  if (hash === null) return { kind: 'mismatch' };
  const emails = [person.email, person.householdEmail].filter((e): e is string => e !== null && e.trim() !== '');
  if (!(await Promise.all(emails.map(emailHash))).includes(hash)) return { kind: 'mismatch' };
  if (amount !== null && item.amount !== null && Math.abs(amount - item.amount) > AMOUNT_TOLERANCE * Math.abs(item.amount)) return { kind: 'mismatch' };
  return { kind: 'ok', person };
}

function differs(prev: StoredRecord | null, next: StoredRecord): boolean {
  return (
    prev === null ||
    prev.unmatched ||
    prev.mondayItemId !== next.mondayItemId ||
    prev.status !== next.status ||
    prev.matchingGiftStatus !== next.matchingGiftStatus ||
    prev.employerStatus !== next.employerStatus ||
    prev.companyName !== next.companyName ||
    prev.matchedAmount !== next.matchedAmount
  );
}

type Outcome = 'applied' | 'unchanged' | 'unresolved' | 'notOnPeople' | 'ownMismatch';
interface Handled { outcome: Outcome; written: boolean; confirmed: boolean; error?: unknown }

/**
 * Resolve, write (when changed) and store one DTD record. A Monday failure part-way stores the
 * record as unmatched (keeping any known item id) so the next file re-handles it, and comes back
 * as `error`; only a D1 failure or a Monday outage (429, 5xx, timeout, spent budget) throws.
 */
async function handle(deps: ApplyDeps, d: DtdDonation, nowISO: string): Promise<Handled> {
  const { monday, db, config } = deps;
  const prev = await getRecord(db, d.donation_identifier);
  const isMondayRow = d.donation_identifier.startsWith(MONDAY_PREFIX);
  const hash = d.donor_email !== null && d.donor_email.trim() !== '' ? await emailHash(d.donor_email) : null;
  const failedOwner = (o: Owner): Outcome => (o.kind === 'notOnPeople' ? 'notOnPeople' : isMondayRow ? 'ownMismatch' : 'unresolved');

  const next: StoredRecord = {
    donationIdentifier: d.donation_identifier,
    mondayItemId: prev?.mondayItemId ?? null,
    source: d.source,
    status: d.status,
    matchingGiftStatus: d.matching_gift_status,
    employerStatus: d.employer_identification_status,
    companyId: str(d.doublethedonation_company_id),
    companyName: d.company_name,
    matchedAmount: d.matched_amount,
    donationDatetime: toISO(d.donation_datetime),
    updatedSeenAt: nowISO,
    unmatched: true, // a carried-forward item id stays retryable until it resolves
    donorEmailHash: hash,
    donationAmount: d.donation_amount,
  };

  // A verified record identical to what's stored needs no Monday calls: re-verifying it could only
  // keep the row as it is.
  if (prev && !prev.unmatched && prev.mondayItemId && !differs(prev, next)) return { outcome: 'unchanged', written: false, confirmed: false };

  // A verified row changes only if the incoming record re-verifies against the very same item.
  // Anything else (no match, another item, mismatch, lookup error) leaves the row and Monday alone.
  let item: DonationItem | null = null;
  let donor: PersonItem | null = null;
  let exported: ExportRow | null = null;
  if (prev && !prev.unmatched && prev.mondayItemId) {
    let outcome: Outcome = 'unresolved';
    try {
      const resolved = await resolve(deps, d.donation_identifier, d.source);
      if (resolved) {
        const owner = await ownedBy(deps, resolved.item, hash, d.donation_amount);
        if (owner.kind === 'ok') { item = resolved.item; donor = owner.person; exported = resolved.exported; } else outcome = failedOwner(owner);
      }
    } catch (err) {
      if (isMondayOutage(err)) throw err; // Monday is down: retry the whole file, not a row at a time
      item = null;
    }
    if (!item || !donor || item.id !== prev.mondayItemId) {
      console.log(`dtd-sync: apply item ${prev.mondayItemId} kept: unverified update`);
      return { outcome, written: false, confirmed: false };
    }
  }

  let written = false;
  let confirmed = false;
  let outcome: Outcome = 'applied';
  try {
    if (!prev || prev.unmatched || !prev.mondayItemId) {
      const resolved = await resolve(deps, d.donation_identifier, d.source);
      if (!resolved) {
        outcome = 'unresolved';
      } else {
        const owner = await ownedBy(deps, resolved.item, hash, d.donation_amount);
        if (owner.kind === 'ok') {
          item = resolved.item;
          donor = owner.person;
          exported = resolved.exported;
        } else {
          console.log(`dtd-sync: apply item ${resolved.item.id} skipped: ${owner.kind === 'mismatch' ? 'donor mismatch' : 'donor not on People'}`);
          next.mondayItemId = null; // a forged record must not claim the item
          outcome = failedOwner(owner);
        }
      }
    }
    if (item && donor) {
      next.mondayItemId = item.id;
      next.unmatched = false;
      const changed = differs(prev, next);
      // Sent to DTD is written only here, on a verified export row, and only until the export is confirmed.
      const confirming = exported !== null && exported.confirmedAt === null;
      const values: Record<string, unknown> = {};
      if (changed && item.matchStatus !== MATCHED) {
        values[config.donations.matchStatus] = { label: matchStatusLabel(d.status, config.statusLabels, false) };
        values[config.donations.dtdStatusRaw] = d.status ?? '';
        values[config.donations.matchCompany] = d.company_name ?? '';
      }
      if (confirming) values[config.donations.sentToDtd] = { date: nowISO.slice(0, 10) };
      if (Object.keys(values).length > 0) {
        await monday.updateDonation(item.id, values);
        written = true;
      }
      if (changed) await writePerson(deps, donor, d.company_name);
      if (confirming) confirmed = await confirmExport(db, item.id, nowISO);
      if (!written && !confirmed) outcome = 'unchanged';
    }
  } catch (err) {
    // Retryable: unmatched rows always count as changed, so the next file rewrites everything.
    await upsertRecord(db, { ...next, unmatched: true });
    // An outage would fail every row after this one the same way and end the upload Done with the
    // rest silently deferred; throw so the queue retries the file (re-applying is idempotent).
    if (isMondayOutage(err)) throw err;
    return { outcome: 'unresolved', written, confirmed, error: err };
  }

  await upsertRecord(db, next);
  return { outcome, written, confirmed };
}

/** DTD Company is the only People column DTD fills; Employer is never touched. */
async function writePerson(deps: ApplyDeps, person: PersonItem, companyName: string | null): Promise<void> {
  if (companyName === null || companyName.trim() === '') return;
  await deps.monday.updatePerson(person.id, { [deps.config.people.dtdCompany]: companyName });
}

/**
 * Apply DTD records, already parsed from an uploaded export, onto Monday. Records that don't land
 * (no gift yet, a Monday failure) are stored and tried again when the next file re-sends them.
 */
export async function applyRecords(deps: ApplyDeps, records: DtdDonation[], now: Date): Promise<ApplyResult> {
  const nowISO = now.toISOString();
  const result: ApplyResult = { rows: records.length, written: 0, unchanged: 0, confirmed: 0, unresolved: 0, notOnPeople: 0, ownMismatch: 0, ownMismatchIds: [] };
  for (const d of records) {
    const r = await handle(deps, d, nowISO);
    if (r.written) result.written++;
    if (r.confirmed) result.confirmed++;
    if (r.outcome === 'unchanged') result.unchanged++;
    else if (r.outcome === 'unresolved') result.unresolved++;
    else if (r.outcome === 'notOnPeople') result.notOnPeople++;
    else if (r.outcome === 'ownMismatch') {
      result.ownMismatch++;
      result.ownMismatchIds.push(d.donation_identifier.slice(MONDAY_PREFIX.length));
    }
    if (r.error !== undefined) logItemFailure('apply', d.donation_identifier, r.error);
  }
  console.log(JSON.stringify({ job: 'apply', ...result }));
  return result;
}
