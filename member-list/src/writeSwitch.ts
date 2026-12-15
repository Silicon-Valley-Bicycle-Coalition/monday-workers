// member-list's side of the write switch (src/flags.ts). A dry run reads the request item, People
// and membership_runs exactly as a live run does and logs the counts; every write to the request
// item is swapped for a skip line. The D1 binding is only ever read (src/db/periods.ts).
import { recordingProxy, type SkipContext } from './flags';
import type { MemberListMondayClient } from './monday/client';

export function dryRunMonday(monday: MemberListMondayClient, ctx: SkipContext): MemberListMondayClient {
  return recordingProxy(monday, 'Monday', { setStatus: undefined, setFailed: undefined, setReady: undefined, clearFiles: undefined, uploadFile: undefined }, ctx);
}
