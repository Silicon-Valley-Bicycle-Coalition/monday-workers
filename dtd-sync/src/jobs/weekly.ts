// The weekly DTD item: each Monday, create a "DTD sync <date>" item on the DTD Sync board, assigned
// to the routine owner, asking them to drop DTD's Donations CSV export into From DTD. Nothing goes
// out to DTD (donors are contacted by the post-gift email, outreach/); the file staff drop is read
// and applied by consumer/ingestExport.ts, which sets Done or Needs review.
import type { DtdSyncConfig } from '../config';
import { daysBefore, todayLosAngeles } from '../dates';
import { redactText } from '../logSafe';
import type { SyncBoardClient } from '../monday/syncBoard';

/** Files are removed from sync items older than this; the item and its notes stay. */
export const FILE_RETENTION_DAYS = 56;

export const STATUS = {
  waiting: 'Waiting for export',
  done: 'Done',
  review: 'Needs review',
} as const;

export const WEEKLY_INSTRUCTIONS =
  "In DTD, open Donations, set the range to the last 90 days, and download the CSV. Send it with the Upload DTD file form at the top of this board, or drop it into this item's From DTD column. Either way, this item turns Done once the file is applied.";

/** Items whose name starts with this are the weekly ones. */
export const WEEKLY_ITEM_PREFIX = 'DTD sync ';

export interface WeeklyDeps {
  board: SyncBoardClient;
  config: DtdSyncConfig;
  /** Write switch `off`: the item for the staff's file is still made, but nothing is deleted. */
  dryRun: boolean;
}

export async function runWeekly(deps: WeeklyDeps, now: Date): Promise<{ itemId: string }> {
  const { board, config, dryRun } = deps;
  if (config.dtdSyncBoard.boardId === 0) {
    console.log('dtd-sync: weekly skipped, dtdSyncBoard.boardId is not set');
    return { itemId: '' };
  }
  const date = todayLosAngeles(now);
  const name = `${WEEKLY_ITEM_PREFIX}${date}`;

  const existing = await board.findItemByName(name);
  if (existing !== null) {
    // This Monday's item is already there; a rerun must not post the instructions or reset a Status staff may have moved on.
    console.log('dtd-sync: weekly item already exists, nothing to do');
    await clearOldFiles(board, date, dryRun);
    return { itemId: existing };
  }

  const itemId = await board.createWeeklyItem(name, config.dtdSyncBoard.ownerUserId);
  await board.setStatus(itemId, STATUS.waiting);
  await board.postUpdate(itemId, WEEKLY_INSTRUCTIONS);
  console.log('dtd-sync: weekly item created');

  await clearOldFiles(board, date, dryRun);
  return { itemId };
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
