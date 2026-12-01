// memberEmails.ts wired to D1 and Monday, for the unsubscribe page and the MemberEmails entrypoint
// (index.ts). Kept apart from memberEmails.ts because it imports run.ts, which imports
// unsubscribe.ts.
import type { WriteMode } from '../flags';
import type { StewardshipConfig } from '../types';
import {
  hasUnappliedUnsubscribe, markUnsubscribeApplied, markUnsubscribeLogged, openUnsubscribesFor, recordUnsubscribe,
} from '../db/stewardshipUnsubscribes';
import type { MemberEmailsDeps, MemberEmailsLog } from './memberEmails';
import { unsubscribeEntry, type MemberEmailsMonday, type StewardshipRunMonday } from './run';

export interface MemberEmailsWiring {
  db: D1Database;
  settings: StewardshipConfig;
  monday: Pick<StewardshipRunMonday, 'setMemberEmailsOff' | 'createTimelineItem'> & MemberEmailsMonday;
  writeMode: () => Promise<WriteMode>;
  log: MemberEmailsLog;
  now: () => Date;
}

export function memberEmailsDeps({ db, settings, monday, writeMode, log, now }: MemberEmailsWiring): MemberEmailsDeps {
  const iso = () => now().toISOString();
  return {
    writeMode,
    log,
    recordUnsubscribe: (itemId, stage, source) => recordUnsubscribe(db, itemId, stage, iso(), source),
    markApplied: (itemId) => markUnsubscribeApplied(db, itemId, iso()),
    hasUnapplied: (itemId) => hasUnappliedUnsubscribe(db, itemId),
    openRows: (itemId) => openUnsubscribesFor(db, itemId),
    markLogged: (row) => markUnsubscribeLogged(db, row, iso()),
    setMemberEmailsOff: (itemId) => monday.setMemberEmailsOff(settings, itemId),
    setMemberEmailsOn: (itemId) => monday.setMemberEmailsOn(settings, itemId),
    readMemberEmailsOff: (itemId) => monday.readMemberEmailsOff(settings, itemId),
    logUnsubscribe: async (row) => {
      await monday.createTimelineItem(unsubscribeEntry(settings, row, { undoHint: false }));
    },
    logTurnedOn: async (itemId) => {
      await monday.createTimelineItem({
        itemId, customActivityId: settings.timelineActivityId, title: 'Turned member emails back on', summary: 'In the member portal',
        content: "<p>The person turned SVBC's welcome and renewal emails back on in the member portal, so Member Emails Off was unticked.</p>",
        timestamp: iso(),
      });
    },
  };
}
