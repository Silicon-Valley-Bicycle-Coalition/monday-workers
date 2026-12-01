// The Member Emails Off setting, changed by a person: the one place an opt-out is saved, shared by
// the unsubscribe page (unsubscribe.ts) and the member portal (the MemberEmails entrypoint in
// index.ts). Imports only types from run.ts, so unsubscribe.ts can use it without an import cycle;
// the D1 and Monday wiring is in memberEmailsDeps.ts.
//
// Saved first: turnOff records the opt-out in D1 (db/stewardshipUnsubscribes.ts) and only then
// tries Monday. Once the row exists the person is unsubscribed, so a hold or a failed Monday write
// is never an error; the daily run finishes rows still open and treats them as opted out meanwhile.
// Write switch: `hold`/`unknown` save the row and leave Monday to the daily run; `on` and `off`
// both tick the box at once, so an opt-out is never dropped because sending is off.
import type { WriteMode } from '../flags';
import type { UnsubscribeSource } from '../db/stewardshipUnsubscribes';
import type { StageKey } from './emails';

export type MemberEmailsLog = (level: 'log' | 'warn' | 'error', outcome: string, extra?: Record<string, unknown>) => void;

export interface TurnOffDeps {
  // D1: save the opt-out (before Monday is tried), then mark it applied once the box is ticked.
  recordUnsubscribe(itemId: string, stage: StageKey | null, source: UnsubscribeSource): Promise<void>;
  markApplied(itemId: string): Promise<void>;
  setMemberEmailsOff(itemId: string): Promise<void>;
  // Read once per call.
  writeMode: () => Promise<WriteMode>;
  // Item id, stage and outcome only: never a token or an address.
  log: MemberEmailsLog;
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'UnknownError');

// 'saved' once the D1 row exists, whatever Monday or the write switch does. Rejects only when the
// row can't be saved: the one case the person must try again.
export async function turnOff(deps: TurnOffDeps, itemId: string, stage: StageKey | null, source: UnsubscribeSource): Promise<'saved'> {
  try {
    await deps.recordUnsubscribe(itemId, stage, source);
  } catch (err) {
    deps.log('error', 'record-failed', { itemId, stage, error: errName(err) });
    throw err;
  }
  const mode = await deps.writeMode();
  if (mode === 'hold' || mode === 'unknown') {
    deps.log('warn', 'saved-held', { itemId, stage, mode });
    return 'saved';
  }
  try {
    await deps.setMemberEmailsOff(itemId);
  } catch (err) {
    deps.log('warn', 'saved-write-deferred', { itemId, stage, mode, error: errName(err) });
    return 'saved';
  }
  // A failure here only means the daily run ticks the box again (harmless) before logging it.
  await deps.markApplied(itemId).catch((err: unknown) => deps.log('warn', 'mark-applied-failed', { itemId, error: errName(err) }));
  deps.log('log', 'unsubscribed', { itemId, stage, mode, source });
  return 'saved';
}
