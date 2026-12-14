import type { CustodianDeps } from './custodian';
import type { GrantRecord } from '../monday/client';
import { currentFiscalYear, localDateParts } from '../rollups/compute';

// The nightly `grants` duty (Felicia, 2026-12-14): list every awarded grant on Grants & Contracts
// that no Donations gift links to. The Donor Roll Call board is built from Donations only, so a
// grant with no gift is missing from it. This duty reads one board and changes nothing.
//
// It alerts (ok: false) only when a grant is newly missing since the last recorded run, and on
// Mondays as a weekly reminder while any are still missing, so the alert item isn't posted to
// every night about the same grants. Every run lists them all in its detail.

export const GRANTS_LISTED_IN_ALERT = 15;

export interface MissingGrant { id: string; name: string; fiscalYear: number; amountCents: number | null }

export interface GrantsDetail {
  checked: number;
  fiscalYears: number[];
  missing: MissingGrant[];
  newlyMissing: string[];
}

// "FY2026" -> 2026. Anything else (Previous, blank, a typo) is not a fiscal year this duty checks.
export function fiscalYearOfLabel(label: string | null): number | null {
  const m = label === null ? null : /^\s*FY\s*(\d{4})\s*$/i.exec(label);
  return m ? Number(m[1]) : null;
}

export function dollars(cents: number | null): string {
  return cents === null ? 'no amount' : `$${Math.round(cents / 100).toLocaleString('en-US')}`;
}

export function missingGrants(grants: GrantRecord[], statusLabels: string[], fiscalYears: number[]): MissingGrant[] {
  const out: MissingGrant[] = [];
  for (const g of grants) {
    if (g.statusLabel === null || !statusLabels.includes(g.statusLabel)) continue;
    const fy = fiscalYearOfLabel(g.fiscalYearLabel);
    if (fy === null || !fiscalYears.includes(fy)) continue;
    if (g.donationItemIds.length > 0) continue;
    out.push({ id: g.id, name: g.name, fiscalYear: fy, amountCents: g.amountCents });
  }
  return out.sort((a, b) => a.fiscalYear - b.fiscalYear || a.name.localeCompare(b.name));
}

export async function runGrants(deps: CustodianDeps, now: Date): Promise<{ ok: boolean; summary: string; detail?: GrantsDetail }> {
  const cfg = deps.config.donationRollups.grantGifts;
  if (cfg === null) return { ok: true, summary: 'grants: not configured, skipped' };

  const current = currentFiscalYear(now, deps.config.fiscalYear);
  const fiscalYears = Array.from({ length: cfg.fiscalYearsBack + 1 }, (_, i) => current - cfg.fiscalYearsBack + i);

  const grants: GrantRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = await deps.mondayClient.pageGrants(cfg, cursor);
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== null);

  const missing = missingGrants(grants, cfg.statusLabels, fiscalYears);
  const last = (await deps.gifts.lastRuns()).find((r) => r.duty === 'grants')?.report as
    { detail?: Partial<GrantsDetail> } | undefined;
  const known = new Set((last?.detail?.missing ?? []).map((m) => m.id));
  const newlyMissing = missing.filter((m) => !known.has(m.id)).map((m) => m.id);
  const detail: GrantsDetail = { checked: grants.length, fiscalYears, missing, newlyMissing };

  const years = fiscalYears.length === 1 ? `FY${fiscalYears[0]}` : `FY${fiscalYears[0]} to FY${fiscalYears[fiscalYears.length - 1]}`;
  if (missing.length === 0) {
    return { ok: true, summary: `grants: every ${cfg.statusLabels.join('/')} grant for ${years} has a gift on Donations (${grants.length} grants checked)`, detail };
  }

  const { year, month, day } = localDateParts(now, deps.config.fiscalYear.timeZone);
  const monday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 1;
  const head = `${missing.length} ${cfg.statusLabels.join('/')} grant${missing.length === 1 ? '' : 's'} for ${years} ` +
    `${missing.length === 1 ? 'has' : 'have'} no gift on Donations, so the Donor Roll Call board can't list ${missing.length === 1 ? 'it' : 'them'}` +
    ` (${newlyMissing.length} new since the last check)`;
  if (newlyMissing.length === 0 && !monday) return { ok: true, summary: `grants: ${head}`, detail };

  // New ones first, so the alert leads with what changed.
  const isNew = new Set(newlyMissing);
  const ordered = [...missing.filter((m) => isNew.has(m.id)), ...missing.filter((m) => !isNew.has(m.id))];
  const shown = ordered.slice(0, GRANTS_LISTED_IN_ALERT)
    .map((m) => `${m.name} (FY${m.fiscalYear}, ${dollars(m.amountCents)}${isNew.has(m.id) ? ', new' : ''})`);
  const more = ordered.length > shown.length ? `; and ${ordered.length - shown.length} more` : '';
  const fix = `Add the gift on Donations and link it in the grant's Donations column. ` +
    `${deps.config.monday.accountUrl}/boards/${cfg.boardId}`;
  return { ok: false, summary: `grants: ${head}: ${shown.join('; ')}${more}. ${fix}`, detail };
}
