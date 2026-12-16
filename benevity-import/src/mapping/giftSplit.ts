import type { ParsedRow } from '../parse/report';
import type { BenevityImportConfig } from '../types';
import { fiscalYearEnding } from './fiscalYear';
import { spreadsheetSafe } from '../util/spreadsheetSafe';

export interface GiftContext {
  row: ParsedRow;
  disbursementPeriodEnding: string;
  organizationItemId: string;
  // null means no Person was resolved (anonymous or withheld) — never a placeholder for "not yet looked up".
  personItemId: string | null;
}

export interface GiftSpec {
  transactionId: string;
  itemName: string;
  columnValues: Record<string, unknown>;
}

export function splitRowIntoGifts(ctx: GiftContext, config: BenevityImportConfig): GiftSpec[] {
  const { row, disbursementPeriodEnding, organizationItemId, personItemId } = ctx;
  const cols = config.benevityImport.donationsColumns;
  const donorLabel = personItemId ? `${row.donorFirstName} ${row.donorLastName}`.trim() : 'Anonymous';
  // Date, and the fiscal year computed from it, follow giftDate; the item name keeps the
  // Donation Date so staff can still tell one row's gifts from another's.
  const giftDate = config.benevityImport.giftDate === 'disbursement' ? disbursementPeriodEnding : row.donationDate;
  const fyEnding = fiscalYearEnding(giftDate);

  // The gift's OWN id (row.transactionId for the employee gift, `${row.transactionId}-match`
  // for the match gift) must be threaded in and written to the column, not closed over from
  // `row.transactionId` — otherwise both gifts would carry the SAME unsuffixed id in
  // `Benevity Transaction ID`, breaking the spec's per-gift idempotency guarantee (the match
  // gift's pre-create lookup in the consumer would never find a match, re-creating it on every
  // retry, while the employee-gift lookup would start returning two items).
  const baseColumns = (amount: number, transactionId: string): Record<string, unknown> => ({
    [cols.amount]: amount,
    [cols.date]: { date: giftDate },
    [cols.disbursementDate]: { date: disbursementPeriodEnding },
    // Fiscal Year Ending is a TEXT column and Gift Type a Status column (text until
    // 2026-11-20). Both take plain strings — a `{date}` or `{label}` object on a text column is
    // what Monday rejects as "invalid value", and a plain string is a label name for a Status.
    [cols.fiscalYearEnding]: fyEnding,
    [cols.status]: { label: 'Received' },
    [cols.anonymousDonor]: { checked: personItemId ? 'false' : 'true' },
    [cols.transactionId]: transactionId,
    ...(personItemId ? { [cols.donor]: { item_ids: [Number(personItemId)] } } : {}),
  });

  const gifts: GiftSpec[] = [];

  if (row.totalDonationToBeAcknowledged > 0) {
    gifts.push({
      transactionId: row.transactionId,
      itemName: spreadsheetSafe(`${donorLabel} - Donation ${row.donationDate} (Benevity)`),
      columnValues: {
        ...baseColumns(row.totalDonationToBeAcknowledged, row.transactionId),
        [cols.giftType]: 'Donation',
      },
    });
  }

  if (row.matchAmount > 0) {
    // With matchDonor 'organization' the company, not the employee, is the match's Donor (and
    // so it is never Anonymous). The item name still names the employee either way.
    const companyIsDonor = config.benevityImport.matchDonor === 'organization';
    gifts.push({
      transactionId: `${row.transactionId}-match`,
      itemName: spreadsheetSafe(`${row.company} - Employer Matching ${donorLabel} ${row.donationDate}`),
      columnValues: {
        ...baseColumns(row.matchAmount, `${row.transactionId}-match`),
        ...(companyIsDonor
          ? {
              [cols.donor]: { item_ids: [Number(organizationItemId)] },
              [cols.anonymousDonor]: { checked: 'false' },
            }
          : {}),
        [cols.giftType]: 'Matching Donation',
        [cols.matchedBy]: { item_ids: [Number(organizationItemId)] },
      },
    });
  }

  return gifts;
}
