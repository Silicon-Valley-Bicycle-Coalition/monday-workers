// benevity-import's side of the write switch (src/flags.ts, spec 2026-10-26): the dry-run version of
// the consumer's deps (the upload route only stamps what it enqueues; the retry route skips). The business logic runs unchanged against them;
// only the last step — the Monday write, or the D1 bookkeeping that records it — is swapped out.
import { logSkip, readOnlyProxy, recordingProxy, stampFor, type SkipContext } from './flags';
import type { DisbursementStore } from './db/disbursements';
import type { RowStore } from './db/rows';
import type { MondayClient, MondayItem } from './monday/client';
import type { BoxClient } from './box/client';
import type { DropoffStore } from './db/boxDropoffs';
import type { ProcessBatchDeps } from './consumer/processBatch';

// The asset id a dry-run addFileToColumn resolves to. processDropoff checks for it, so a dry run
// never records an upload (or enqueues an ingest) for an asset that doesn't exist.
export const DRY_RUN_ASSET_ID = 'dry-run';

// Everything a skip line needs except the delivery, which is per request (or per message).
export type BatchSkipContext = Omit<SkipContext, 'deliveryId'>;

// Row-ledger writes a dry run must not make: a row marked 'written' or 'needs-review' against a
// placeholder worklist/Donation item id would survive the flip back to `on`, and a requeue would
// move a row out of the state staff left it in.
const ROW_STORE_MUTATORS = ['updateStatus', 'requeueRow', 'requeueDisbursementRows'] as const;

/**
 * A MondayClient that forwards reads and records each create/update/archive as a skip line. A
 * create resolves to a placeholder `{ id: 'dry-run-N' }` so the chained steps (a worklist item's
 * id, a Donation's id) still run; nothing persists that id (the stores below).
 */
export function dryRunMondayClient(client: MondayClient, ctx: SkipContext): MondayClient {
  const recorded = recordingProxy(client, 'Monday', {
    createItem: function (): MondayItem {
      return { id: `dry-run-${this.n}`, name: '' };
    },
    changeColumnValues: undefined,
    archiveItem: undefined,
  }, ctx);
  // The report's bytes hold donor names and emails, and logSkip at debug level would serialize a
  // Uint8Array element by element; so this write logs only the ids and the byte count, never the
  // file name or content.
  return new Proxy(recorded, {
    get(obj, prop, receiver) {
      if (prop !== 'addFileToColumn') return Reflect.get(obj, prop, receiver);
      return async (itemId: string, columnId: string, _fileName: string, bytes: Uint8Array) => {
        logSkip(ctx, 'Monday', 'addFileToColumn', [itemId, columnId, bytes.byteLength]);
        return { assetId: DRY_RUN_ASSET_ID };
      };
    },
  });
}

/**
 * The disbursement ledger with `claimWorklistItemId` dropped. Dropped to undefined it would read
 * as "another delivery recorded its item first", and the route would then archive the (placeholder)
 * item as a duplicate; so it reports the claim as won, echoing the item id it was given.
 */
export function dryRunDisbursementStore(store: DisbursementStore): DisbursementStore {
  const readOnly = readOnlyProxy(store, ['claimWorklistItemId'] as const);
  return new Proxy(readOnly, {
    get: (target, prop, receiver) =>
      prop === 'claimWorklistItemId' ? async (_id: number, itemId: string) => itemId : Reflect.get(target, prop, receiver),
  });
}

/**
 * A BoxClient that forwards reads (getFile, downloadText, nameExists) and records uploads and
 * deletes. Logged by hand, like addFileToColumn above: a file name carries amounts and the bytes
 * hold donor data, so only the folder or file id and the byte count are logged.
 */
export function dryRunBoxClient(client: BoxClient, ctx: SkipContext): BoxClient {
  return new Proxy(client, {
    get(obj, prop, receiver) {
      if (prop === 'uploadFile') {
        return async (folderId: string, _name: string, bytes: Uint8Array) => {
          logSkip(ctx, 'Box', 'uploadFile', [folderId, bytes.byteLength]);
          return { fileId: 'dry-run' };
        };
      }
      if (prop === 'deleteFile') {
        return async (fileId: string) => {
          logSkip(ctx, 'Box', 'deleteFile', [fileId]);
        };
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(obj) : value;
    },
  });
}

// The drop-off ledger with `update` dropped: a dry run's row stays `received`, so it never reads
// as filed or done once writes are back on (Martha re-saves the file to process it for real).
export function dryRunDropoffStore(store: DropoffStore): DropoffStore {
  return readOnlyProxy(store, ['update'] as const);
}

export function dryRunRowStore(store: RowStore): RowStore {
  return readOnlyProxy(store, ROW_STORE_MUTATORS);
}

/**
 * The consumer's deps under `off` (or for a `dropped` message). Ingesting a report still records
 * the upload, its disbursements and rows (seen data, so a re-upload isn't mistaken for new), Monday
 * writes are logged, and every row it enqueues is stamped `dropped` so it stays a dry run too. A
 * Box drop-off reads the file, logs its Monday and Box writes, and leaves its row `received`.
 */
export function dryRunConsumerDeps(deps: ProcessBatchDeps, ctx: SkipContext): ProcessBatchDeps {
  const stamp = stampFor('off');
  return {
    ...deps,
    queue: { sendBatch: (messages) => deps.queue.sendBatch(messages.map((m) => ({ ...m, ...stamp }))) },
    rowStore: dryRunRowStore(deps.rowStore),
    disbursementStore: dryRunDisbursementStore(deps.disbursementStore),
    mondayClient: dryRunMondayClient(deps.mondayClient, ctx),
    ...(deps.boxClient ? { boxClient: dryRunBoxClient(deps.boxClient, ctx) } : {}),
    ...(deps.dropoffStore ? { dropoffStore: dryRunDropoffStore(deps.dropoffStore) } : {}),
  };
}
