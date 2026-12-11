// Reads a class's roster from the Event Registrations board (the Volunteers board for a volunteer event). Addresses are the real ones:
// the one-email-per-address rule in plan.ts must see them. sandboxRecipients swaps them in
// afterwards, once the recipients are planned.
import type { AttendeeStore } from '../db/attendees';
import { isActive, statusText, type MondayClient } from '../monday/client';
import type { EventbriteSyncConfig } from '../types';
import { toAttendance } from '../mapping/volunteer';
import { parseHourValue } from '../mapping/rowShift';
import { PLACEHOLDER_COLUMN_ID } from '../config';
import { audienceSource } from './audienceSource';
import type { AudienceRole, Recipient, RosterEntry } from './plan';

export interface RosterDeps {
  attendeeStore: AttendeeStore;
  mondayClient: MondayClient;
  config: EventbriteSyncConfig;
}

// Ledger order (received_at, then attendee_id) is the "first registration" order the planner
// uses for the one-email-per-address rule, so it is kept. Once the Volunteers board is configured, a
// volunteer event's ledger item ids are Volunteers-board items; their Status is mapped to the
// attendance words plan.ts reads. Before then they are Event Registrations rows, read by Role.
export async function loadRoster(eventId: string, deps: RosterDeps, audience: AudienceRole = 'Participant'): Promise<RosterEntry[]> {
  const { config } = deps;
  const source = audienceSource(config, audience);
  if (source.board === null) {
    throw new Error(`eventbrite-sync class emails: the ${source.boardName} board is not configured`);
  }
  const rc = config.attendeeSync.registrations;

  const itemIds = [...new Set((await deps.attendeeStore.listByEvent(eventId)).map((a) => a.mondayItemId).filter((id): id is string => id !== null))];
  if (itemIds.length === 0) return [];
  const onVolunteersBoard = source.boardName === 'volunteers';
  const vc = config.attendeeSync.volunteers;
  // A placeholder column is not configured yet: read nothing from it.
  const configured = (id: string): string[] => (id === PLACEHOLDER_COLUMN_ID ? [] : [id]);
  const columns = onVolunteersBoard
    ? [source.statusColumn, source.emailColumn, source.firstNameColumn, ...configured(vc.ticketTypeColumn), ...configured(vc.startTimeColumn), ...configured(vc.endTimeColumn)]
    : [rc.attendanceColumn, rc.roleColumn, rc.attendeeEmailColumn, rc.firstNameColumn];
  const fetched = await deps.mondayClient.getItems(source.board, itemIds, columns);
  // items(ids:) also returns archived and deleted items, and omits purged ones: all are gone.
  const byId = new Map(fetched.filter(isActive).map((item) => [item.id, item]));
  return itemIds.flatMap((id) => {
    const item = byId.get(id);
    if (item === undefined) return [];
    const email = (item.columns[source.emailColumn] ?? '').trim();
    if (onVolunteersBoard) {
      return [{
        registrationId: item.id, attendance: toAttendance(statusText(item, source.statusColumn)) ?? '', role: 'Volunteer', email,
        firstName: source.firstNameOf(item.columns[source.firstNameColumn] ?? ''), name: item.name,
        shift: configured(vc.ticketTypeColumn).length === 0 ? '' : (item.columns[vc.ticketTypeColumn] ?? '').trim(),
        start: configured(vc.startTimeColumn).length === 0 ? null : parseHourValue(item.values[vc.startTimeColumn] ?? null),
        end: configured(vc.endTimeColumn).length === 0 ? null : parseHourValue(item.values[vc.endTimeColumn] ?? null),
      }];
    }
    return [{
      registrationId: item.id,
      attendance: statusText(item, rc.attendanceColumn),
      role: statusText(item, rc.roleColumn),
      email,
      firstName: (item.columns[rc.firstNameColumn] ?? '').trim(),
      name: item.name,
      shift: '',
      start: null,
      end: null,
    }];
  });
}

// Sandbox only: every email goes to one inbox. Applied after planning, never to the roster.
export function sandboxRecipients<T extends Recipient>(recipients: T[], config: EventbriteSyncConfig): T[] {
  const { sandboxRecipient } = config.attendeeSync.classEmails;
  if (sandboxRecipient === null) return recipients;
  return recipients.map((r) => ({ ...r, email: sandboxRecipient }));
}
