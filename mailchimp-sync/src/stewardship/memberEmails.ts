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
import type { UnsubscribeRow, UnsubscribeSource } from '../db/stewardshipUnsubscribes';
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

export interface MemberEmailsDeps extends TurnOffDeps {
  // D1: whether an opt-out is saved that Monday doesn't show yet; this person's opt-outs still
  // owed their tick or timeline entry, oldest first; and closing one.
  hasUnapplied(itemId: string): Promise<boolean>;
  openRows(itemId: string): Promise<UnsubscribeRow[]>;
  markLogged(row: UnsubscribeRow): Promise<void>;
  // Monday: the People checkbox.
  readMemberEmailsOff(itemId: string): Promise<boolean>;
  setMemberEmailsOn(itemId: string): Promise<void>;
  // Timeline: an opt-out's entry, without its "to undo" line, and the entry for turning back on.
  logUnsubscribe(row: UnsubscribeRow): Promise<void>;
  logTurnedOn(itemId: string): Promise<void>;
}

// Turns the emails back on, from the member portal. The one direction allowed to fail: anything
// but `on` changes nothing and answers 'held', as does a Monday failure midway (every step is a
// set, so trying again is safe). It first finishes this person's open opt-outs (tick, timeline
// entry, logged), so staff see the opt-out and the return in order and the daily run finds nothing
// stale; then unticks the box and adds its own entry.
export async function turnOn(deps: MemberEmailsDeps, itemId: string): Promise<'on' | 'held'> {
  const mode = await deps.writeMode();
  if (mode !== 'on') {
    deps.log('warn', 'turn-on-held', { itemId, mode });
    return 'held';
  }
  try {
    for (const row of await deps.openRows(itemId)) {
      if (row.appliedAt === null) {
        await deps.setMemberEmailsOff(itemId);
        await deps.markApplied(itemId);
      }
      await deps.logUnsubscribe(row);
      await deps.markLogged(row);
    }
    await deps.setMemberEmailsOn(itemId);
    await deps.logTurnedOn(itemId);
  } catch (err) {
    deps.log('warn', 'turn-on-failed', { itemId, error: errName(err) });
    return 'held';
  }
  deps.log('log', 'turned-on', { itemId });
  return 'on';
}

// Whether member emails are off for the person: an opt-out saved but not yet ticked counts, and is
// answered without Monday. Rejects when the checkbox can't be read.
export async function state(deps: MemberEmailsDeps, itemId: string): Promise<{ off: boolean }> {
  if (await deps.hasUnapplied(itemId)) return { off: true };
  return { off: await deps.readMemberEmailsOff(itemId) };
}
