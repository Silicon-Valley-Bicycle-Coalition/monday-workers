import { BoxApiError, type BoxClient } from '../box/client';
import type { DropoffPatch, DropoffRow, DropoffStore } from '../db/boxDropoffs';
import type { MondayClient } from '../monday/client';
import { MondayApiError } from '../monday/graphql';
import { isMondayOutage } from '../monday/outage';
import { ensureWorklistItem } from '../matching/worklist';
import { parseBenevityReport, splitCsvLine, type ParsedBlock } from '../parse/report';
import { workbookName } from '../workbook/name';
import { buildWorkbook } from '../workbook/xlsx';
import { sendInBatches } from '../util/sendBatch';
import { DRY_RUN_ASSET_ID } from '../writeSwitch';
import { errorClass } from '../logSafe';
import type { BenevityImportConfig } from '../types';
import { MAX_REPORT_LENGTH, ReportTooLargeError } from './ingestUpload';
import type { DropoffMessage, ProcessBatchDeps } from './processBatch';

// The Box drop-off consumer (design: docs/superpowers/specs/2026-12-10-benevity-box-dropoff-design.md).
// A Benevity CSV saved into the watched folder is attached to a new Benevity Uploads item and
// ingested through the existing upload path, each new disbursement in it is filed beside it as
// `YYMMDD Benevity <net>.xlsx`, and the CSV is then deleted. Every step records its result in
// box_dropoffs before the next starts, so a retried message resumes where the last one stopped.
//
// Logs carry Box file, Monday item and asset ids only: file and workbook names carry amounts, and
// the report itself donor names and emails.

export type DropoffDeps = ProcessBatchDeps & { boxClient: BoxClient; dropoffStore: DropoffStore };

// What happened to one block of the report, recorded in box_dropoffs.workbooks before the Monday
// item is created. `pending` is a block to file; it ends `written` or `exists`.
export type WorkbookOutcome = 'pending' | 'written' | 'exists' | 'repeat' | 'pre-cutoff' | 'header-error';

export interface WorkbookEntry {
  blockIndex: number;
  disbursementId: string;
  outcome: WorkbookOutcome;
}

// A drop-off that can't go any further whatever is retried: it gets a Review item and status `error`.
class PermanentDropoffError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'PermanentDropoffError';
  }
}

const FINISHED: ReadonlySet<DropoffRow['status']> = new Set(['done', 'ignored', 'kept', 'error']);

export async function processDropoff(msg: DropoffMessage, deps: DropoffDeps): Promise<void> {
  const box = deps.config.box;
  if (box === null) {
    // Thrown, so the queue retries: the drop-off waits until this environment has its Box folder.
    throw new Error('benevity drop-off: config.box is not set in this environment');
  }
  const { boxFileId, boxVersionId } = msg;
  const { row: stored } = await deps.dropoffStore.record(boxFileId, boxVersionId, deps.now());
  if (FINISHED.has(stored.status)) return; // a redelivery of a finished drop-off

  // Kept in step with every update, so the steps below follow on within this attempt even when
  // the update itself is dropped (a dry run leaves the row at `received`).
  const row: DropoffRow = { ...stored };
  const save = async (patch: DropoffPatch): Promise<void> => {
    Object.assign(row, patch);
    await deps.dropoffStore.update(row.id, patch);
  };

  let fileName: string | null = null;
  try {
    // 1. Only a .csv directly in the watched folder. The Worker's own .xlsx workbooks land in the
    // same folder and come back through the webhook: they stop here, after one read.
    const info = await deps.boxClient.getFile(boxFileId);
    if (info === null || info.parentId !== box.folderId || !/\.csv$/i.test(info.name)) {
      await save({ status: 'ignored', reason: 'not a .csv in the watched folder' });
      console.log(`benevity drop-off: Box file "${boxFileId}" ignored: not a .csv in the watched folder`);
      return;
    }
    // A newer version saved before this one started is its own drop-off (its own row and message);
    // this one makes no write, so the newer version is the one imported and filed.
    if (isNewerVersion(info.versionId, boxVersionId) && row.status === 'received' && row.mondayItemId === null) {
      await save({ status: 'ignored', reason: 'superseded by a newer version of the file' });
      console.log(`benevity drop-off: Box file "${boxFileId}" version "${boxVersionId}" ignored: a newer version was saved`);
      return;
    }
    fileName = info.name;

    // 2. Only a Benevity report (the parser's own test: its first line).
    const text = await deps.boxClient.downloadText(boxFileId);
    if (text.length > MAX_REPORT_LENGTH) throw new ReportTooLargeError(`${text.length} characters`);
    if (!isBenevityReport(text)) {
      await save({ status: 'ignored', reason: 'not a Benevity report' });
      console.log(`benevity drop-off: Box file "${boxFileId}" ignored: not a Benevity report`);
      return;
    }

    // 3. Parse, and classify every block once. The classification is recorded before anything is
    // written and never redone: once the ingest has run, every block would read as a repeat.
    let blocks: ParsedBlock[];
    try {
      blocks = parseBenevityReport(text);
    } catch {
      throw new PermanentDropoffError('it could not be read as a Benevity report');
    }
    let plan = parsePlan(row.workbooks);
    if (plan.length === 0) {
      plan = await classifyBlocks(blocks, box.platformLabel, deps);
      await save({ workbooks: JSON.stringify(plan) });
    } else if (plan.length !== blocks.length) {
      throw new PermanentDropoffError('the file no longer matches what was recorded for it');
    }

    // 4. The Monday side: an Uploads item, the CSV in its file column, and the ingest.
    if (row.status === 'received') {
      await attachToMonday(msg, info.name, text, blocks, box.platformLabel, row, save, deps);
      await save({ status: 'attached' });
      console.log(`benevity drop-off: Box file "${boxFileId}" attached as asset "${row.mondayAssetId}" on item "${row.mondayItemId}"`);
    }

    // 5. One workbook per new disbursement, beside the CSV. Never over a file of the same name.
    if (row.status === 'attached') {
      for (const entry of plan) {
        if (entry.outcome !== 'pending') continue;
        const block = blocks[entry.blockIndex]!; // plan.length === blocks.length, checked above
        const name = workbookName(block, box.platformLabel)!; // classified pending only with a name
        entry.outcome = await fileWorkbook(box.folderId, name, block, deps.boxClient);
        await save({ workbooks: JSON.stringify(plan) });
      }
      await save({ status: 'filed' });
    }

    // 6. Delete the CSV only when every block is accounted for. A header error keeps it: that
    // block has no workbook, and the CSV is the only copy of it in the folder.
    if (row.status === 'filed') {
      if (plan.some((entry) => entry.outcome === 'header-error')) {
        await save({ status: 'kept', reason: 'a block has a header error; the CSV stays in the folder' });
        console.log(`benevity drop-off: Box file "${boxFileId}" kept: a block has a header error`);
        return;
      }
      // Don't delete a newer version saved meanwhile: it is its own drop-off, still to be processed.
      const current = await deps.boxClient.getFile(boxFileId);
      if (current !== null && isNewerVersion(current.versionId, boxVersionId)) {
        await save({ status: 'kept', reason: 'a newer version of the file was saved; it is processed on its own' });
        console.log(`benevity drop-off: Box file "${boxFileId}" kept: a newer version was saved`);
        return;
      }
      if (current !== null) {
        try {
          // If-Match closes the gap between that read and the delete: Box refuses (412) if a newer
          // version was saved in between. An unknown etag ('') sends none.
          await deps.boxClient.deleteFile(boxFileId, current.etag || undefined);
        } catch (err) {
          if (!(err instanceof BoxApiError && err.httpStatus === 412)) throw err;
          await save({ status: 'kept', reason: 'a newer version of the file was saved; it is processed on its own' });
          console.log(`benevity drop-off: Box file "${boxFileId}" kept: a newer version was saved before the delete`);
          return;
        }
      }
      await save({ status: 'done', reason: null });
      console.log(`benevity drop-off: Box file "${boxFileId}" done`);
    }
  } catch (err) {
    const cause = permanentCause(err);
    if (cause === null) throw err; // transient: the queue retries, and the next attempt resumes
    console.error(`benevity drop-off: Box file "${boxFileId}" failed for good: ${errorClass(err)}`);
    await postDropoffReview(deps.mondayClient, deps.config, boxFileId, fileName, cause, deps.now());
    await save({ status: 'error', reason: cause });
  }
}

// Box's current version of the file is not the one this message is for. An unknown version ('')
// never counts as newer.
function isNewerVersion(currentVersionId: string, messageVersionId: string): boolean {
  return currentVersionId !== '' && currentVersionId !== messageVersionId;
}

// The parser's own test (parseBenevityReport): the first non-blank line, after any byte-order
// mark, starts "Donations Report". A spreadsheet's padding (",,,") counts as blank.
function isBenevityReport(text: string): boolean {
  const first = text
    .replace(/^﻿/, '')
    .split(/\r\n|\n/)
    .find((line) => !/^[,\s]*$/.test(line));
  return first !== undefined && /^Donations Report\b/i.test(first);
}

function parsePlan(workbooks: string): WorkbookEntry[] {
  try {
    const parsed: unknown = JSON.parse(workbooks);
    return Array.isArray(parsed) ? (parsed as WorkbookEntry[]) : [];
  } catch {
    return [];
  }
}

// A block gets a workbook only when it has a trustworthy date and net (no header error, and rows
// to date it by), its Period Ending is on or after the import cutoff, and its Disbursement ID is
// new to D1 (else it was filed already, and may since have moved to a Processed folder).
async function classifyBlocks(blocks: ParsedBlock[], platformLabel: string, deps: DropoffDeps): Promise<WorkbookEntry[]> {
  const cutoff = deps.config.benevityImport.minDisbursementDate;
  const plan: WorkbookEntry[] = [];
  for (const [blockIndex, block] of blocks.entries()) {
    let outcome: WorkbookOutcome;
    if (workbookName(block, platformLabel) === null) outcome = 'header-error';
    else if (block.periodEnding < cutoff) outcome = 'pre-cutoff';
    else if ((await deps.disbursementStore.findByDisbursementId(block.disbursementId)) !== null) outcome = 'repeat';
    else outcome = 'pending';
    plan.push({ blockIndex, disbursementId: block.disbursementId, outcome });
  }
  return plan;
}

// `Benevity <YYMMDD> <net>` from the first block that has a workbook name; no donor data.
function mondayItemName(blocks: ParsedBlock[], platformLabel: string, boxFileId: string): string {
  for (const block of blocks) {
    const name = workbookName(block, platformLabel);
    if (name !== null) return `Benevity ${name.slice(0, 6)} ${block.reportedNetTotal.toFixed(2)}`;
  }
  return `Benevity drop-off ${boxFileId}`;
}

async function attachToMonday(
  msg: DropoffMessage,
  fileName: string,
  text: string,
  blocks: ParsedBlock[],
  platformLabel: string,
  row: DropoffRow,
  save: (patch: DropoffPatch) => Promise<void>,
  deps: DropoffDeps
): Promise<void> {
  const boardId = deps.config.monday.boards.benevityUploads;
  if (boardId === null) throw new Error('config: monday.boards.benevityUploads is not configured');
  const { fileColumn, uploadsGroupId } = deps.config.benevityImport.uploadsBoard;

  // An item id on record with no asset means an earlier attempt failed during or after the
  // attach. Monday's file upload isn't idempotent, so adopt a file already there first.
  const resumed = row.mondayItemId !== null;
  if (row.mondayItemId === null) {
    const item = await deps.mondayClient.createItem(boardId, mondayItemName(blocks, platformLabel, msg.boxFileId), {}, uploadsGroupId);
    await save({ mondayItemId: item.id });
  }
  const itemId = row.mondayItemId!; // set just above, or on record
  if (row.mondayAssetId === null) {
    let assetId: string | null = null;
    if (resumed) {
      const found = await deps.mondayClient.fetchItemAssets(itemId, fileColumn);
      assetId = found?.assetIds[0] ?? null;
    }
    assetId ??= (await deps.mondayClient.addFileToColumn(itemId, fileColumn, fileName, new TextEncoder().encode(text))).assetId;
    await save({ mondayAssetId: assetId });
  }
  const assetId = row.mondayAssetId!; // set just above, or on record

  // A dry run's attach made no asset, so there is nothing to record or ingest.
  if (assetId === DRY_RUN_ASSET_ID) return;
  // The upload webhook may have recorded the asset first (Monday can fire it for an API upload).
  if ((await deps.uploadStore.getUploadByAssetId(assetId)) === null) {
    try {
      await deps.uploadStore.createUpload(assetId, deps.now());
    } catch (err) {
      if ((await deps.uploadStore.getUploadByAssetId(assetId)) === null) throw err;
    }
  }
  // The ingest is idempotent per asset, so re-sending it on a resumed attempt is harmless.
  await sendInBatches(deps.queue, [{ assetId, ...(msg.writeStamp ? { writeStamp: msg.writeStamp } : {}) }]);
}

async function fileWorkbook(folderId: string, name: string, block: ParsedBlock, boxClient: BoxClient): Promise<'written' | 'exists'> {
  if (await boxClient.nameExists(folderId, name)) return 'exists';
  try {
    await boxClient.uploadFile(folderId, name, buildWorkbook(block.lines.map((line) => splitCsvLine(line))));
    return 'written';
  } catch (err) {
    // Saved meanwhile (by Martha, or an earlier attempt whose result wasn't recorded): leave it.
    if (err instanceof BoxApiError && err.httpStatus === 409) return 'exists';
    throw err;
  }
}

// What staff read on the Review item for a failure no retry will fix, or null for a transient one.
function permanentCause(err: unknown): string | null {
  if (err instanceof PermanentDropoffError) return err.detail;
  if (err instanceof ReportTooLargeError) {
    return `it is larger than ${MAX_REPORT_LENGTH / (1024 * 1024)} MB, too large to be a Benevity report`;
  }
  if (err instanceof BoxApiError) {
    const status = err.httpStatus;
    // 404 (gone: the next attempt sees it and stops), 409, 429 and an expired token (401) are worth a retry.
    if (status >= 400 && status < 500 && ![401, 404, 409, 429].includes(status)) return `Box refused the request (HTTP ${status})`;
    return null;
  }
  if (err instanceof MondayApiError && !isMondayOutage(err)) return `Monday refused the change (${errorClass(err)})`;
  return null;
}

/**
 * Posts (or, on a later failure of the same file, updates) the Review item on Benevity Uploads for
 * a drop-off that can't be processed. Its Retry column is left blank: re-saving the CSV is the
 * retry, as a new Box version is a new drop-off. The reason names the file; the item name doesn't.
 */
export async function postDropoffReview(
  mondayClient: MondayClient,
  config: BenevityImportConfig,
  boxFileId: string,
  fileName: string | null,
  cause: string,
  now: string
): Promise<string> {
  const file = fileName !== null ? `"${fileName}"` : `(Box file ${boxFileId})`;
  return ensureWorklistItem(
    mondayClient,
    config,
    {
      key: `dropoff ${boxFileId}`,
      reason: `Couldn't process the Benevity report ${file} saved in Box: ${cause}. Once that is fixed, save the CSV into the folder again.`,
      name: `Benevity drop-off ${boxFileId}`,
      email: '',
      company: '',
      amount: 0,
      date: now.slice(0, 10),
    },
    null,
    { retryLabel: false }
  );
}
