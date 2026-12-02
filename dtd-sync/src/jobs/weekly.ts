// The weekly DTD import: each Monday, put the gifts DTD should see into a CSV and attach it to a
// "DTD sync <date>" item on the DTD Sync board, assigned to the routine owner. Staff upload the
// file to DTD by hand. This job never writes Sent to DTD: only DTD's own export confirms a gift
// (jobs/applyRecords.ts), and recordExports here only notes what went into the file.
import type { DtdSyncConfig } from '../config';
import { recordExports } from '../db/pushes';
import { daysBefore, todayLosAngeles } from '../dates';
import { selectOutbound, toDtdImportCsv } from '../manual/outbound';
import { redactText } from '../logSafe';
import type { DtdMondayClient } from '../monday/client';
import type { SyncBoardClient } from '../monday/syncBoard';

/** Files are removed from sync items older than this; the item and its notes stay. */
export const FILE_RETENTION_DAYS = 56;

export const STATUS = {
  ready: 'Ready to upload',
  nothing: 'Nothing to send',
  done: 'Done',
  review: 'Needs review',
} as const;

export interface WeeklyDeps {
  board: SyncBoardClient;
  monday: DtdMondayClient;
  /** A dry run passes dryRunDb here, so exports are not recorded; the item and file are still made. */
  db: D1Database;
  config: DtdSyncConfig;
  /** Write switch `off`: board writes for the staff's file still happen, but nothing is deleted. */
  dryRun: boolean;
}

export async function runWeekly(deps: WeeklyDeps, now: Date): Promise<{ itemId: string; rows: number }> {
  const { board, monday, db, config, dryRun } = deps;
  if (config.dtdSyncBoard.boardId === 0) {
    console.log('dtd-sync: weekly skipped, dtdSyncBoard.boardId is not set');
    return { itemId: '', rows: 0 };
  }
  const date = todayLosAngeles(now);
  const name = `DTD sync ${date}`;

  const existing = await board.findItemByName(name);
  if (existing !== null && (await board.hasToDtdFile(existing))) {
    // This Monday's file is already attached; a rerun must not attach a second or re-record.
    console.log('dtd-sync: weekly already has its file, nothing to do');
    await clearOldFiles(board, date, dryRun);
    return { itemId: existing, rows: 0 };
  }

  const skipped = new Map<string, number>();
  const rows = await selectOutbound({ monday, db, config }, now, (reason) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1));
  const itemId = existing ?? (await board.createWeeklyItem(name, config.dtdSyncBoard.ownerUserId));
  const skipNote = [...skipped].map(([reason, n]) => (reason === 'expired-unconfirmed' ? `expired unconfirmed: ${n}` : `${n} left out (${reason})`)).join(', ');

  if (rows.length === 0) {
    await board.setStatus(itemId, STATUS.nothing);
    if (skipNote !== '') await board.postUpdate(itemId, `No gifts to send this week. ${skipNote}.`);
  } else {
    try {
      await board.uploadFile(itemId, config.dtdSyncBoard.toDtd, `dtd-import-${date}.csv`, toDtdImportCsv(rows, config.dtd.campaign));
    } catch (err) {
      // The item exists with no file. Nothing was recorded, so next Monday's selection still has these gifts.
      await board.setStatus(itemId, STATUS.review).catch(() => undefined);
      await board.postUpdate(itemId, "The file could not be attached; next Monday's file will include these gifts.").catch(() => undefined);
      throw err;
    }
    // Only a delivered file counts as an export, and it is recorded at once: a failure between the
    // upload and here would leave a file a rerun skips (it sees the file) with nothing recorded. If
    // recording fails the file is still good, so tell staff to check before rethrowing.
    try {
      await recordExports(db, rows.map((r) => ({ mondayItemId: r.itemId, giftDate: r.giftDate })), now.toISOString());
    } catch (err) {
      await board.setStatus(itemId, STATUS.review).catch(() => undefined);
      await board.postUpdate(itemId, 'The file was attached, but recording its gifts failed. Check the dtd-sync logs.').catch(() => undefined);
      throw err;
    }
    await board.setStatus(itemId, STATUS.ready);
    await board.postUpdate(itemId, `${rows.length} gift${rows.length === 1 ? '' : 's'} in this file.${skipNote === '' ? '' : ` ${skipNote}.`}`);
  }
  console.log(`dtd-sync: weekly ${rows.length} gifts, ${skipped.size === 0 ? 'none' : [...skipped.values()].reduce((a, b) => a + b, 0)} left out`);

  await clearOldFiles(board, date, dryRun);
  return { itemId, rows: rows.length };
}

// Housekeeping must not fail the week's run.
async function clearOldFiles(board: SyncBoardClient, today: string, dryRun: boolean): Promise<void> {
  try {
    for (const item of await board.itemsOlderThan(daysBefore(today, FILE_RETENTION_DAYS))) {
      if (!item.hasFiles) continue;
      if (dryRun) console.log(`dtd-sync: weekly would clear files on item ${item.id}`);
      else await board.clearFiles(item.id);
    }
  } catch (err) {
    console.log(`dtd-sync: weekly file cleanup failed ${err instanceof Error ? redactText(err.message).slice(0, 200) : 'unknown error'}`);
  }
}
