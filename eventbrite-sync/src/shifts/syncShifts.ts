// Shift subitems on the Events board (Volunteer's Journey spec, "Shift details" and "Shift need").
// One subitem per Eventbrite ticket type of a volunteer listing, found again by its ticket class id.
// The integration owns its name, Capacity (quantity_total) and Signed Up (quantity_sold); staff own
// Meeting Point and What to Bring, which this never writes. A ticket type deleted in Eventbrite keeps
// its subitem, for staff to remove. Off unless attendeeSync.shifts is set.
import { isActive, type MondayClient } from '../monday/client';
import type { EventbriteClient, EventbriteTicketClass } from '../eventbrite/client';
import type { EventbriteSyncConfig, ShiftsConfig } from '../types';

export interface ShiftDeps {
  eventbriteClient: EventbriteClient;
  mondayClient: MondayClient;
  config: EventbriteSyncConfig;
}

// A shift's name as Eventbrite shows it; the id stands in for a ticket type with no name.
export function shiftName(tc: EventbriteTicketClass): string {
  const name = (tc.name ?? '').trim();
  return name === '' ? `Ticket type ${tc.id}` : name;
}

const numberText = (n: number | null | undefined): string => (typeof n === 'number' && Number.isFinite(n) ? String(n) : '');

// The integration-owned values of one shift, as Monday column values; '' clears a number column.
export function shiftValues(tc: EventbriteTicketClass, cfg: ShiftsConfig): Record<string, string> {
  return {
    [cfg.columns.capacity]: numberText(tc.quantity_total),
    [cfg.columns.signedUp]: numberText(tc.quantity_sold),
  };
}

// Creates or updates the shift subitems of one volunteer listing's Events item. Returns how many
// subitems it created and changed. Throws on an Eventbrite or Monday failure; the callers decide
// whether that fails their message.
export async function syncShifts(eventId: string, eventItemId: string, deps: ShiftDeps): Promise<{ created: number; changed: number }> {
  const cfg = deps.config.attendeeSync.shifts;
  const { eventbriteClient, mondayClient } = deps;
  if (!cfg || !eventbriteClient.getTicketClasses || !mondayClient.createSubitem) return { created: 0, changed: 0 };
  // Donation ticket types are not places to fill.
  const classes = (await eventbriteClient.getTicketClasses(eventId)).filter((tc) => tc.donation !== true);
  let created = 0, changed = 0;
  for (const tc of classes) {
    const values = shiftValues(tc, cfg);
    const name = shiftName(tc);
    const found = (await mondayClient.findItemsByColumnValues(cfg.subitemsBoardId, [{ columnId: cfg.columns.ticketClassId, value: tc.id }],
      [cfg.columns.capacity, cfg.columns.signedUp])).filter(isActive);
    const existing = found[0];
    if (existing === undefined) {
      await mondayClient.createSubitem(eventItemId, name, { ...values, [cfg.columns.ticketClassId]: tc.id });
      created++;
      continue;
    }
    // Compare before writing: most calls change nothing, and Monday's budget is shared.
    const diff: Record<string, string> = {};
    for (const [col, v] of Object.entries(values)) if ((existing.columns[col] ?? '') !== v) diff[col] = v;
    if (existing.name !== name) diff.name = name;
    if (Object.keys(diff).length > 0) {
      await mondayClient.changeColumnValues(cfg.subitemsBoardId, existing.id, diff);
      changed++;
    }
  }
  return { created, changed };
}

// The consumer's call: never fails the message it rides on, because the shift counts are a view
// that the next sign-up or event update corrects.
export async function syncShiftsQuietly(eventId: string, eventItemId: string | null, deps: ShiftDeps): Promise<void> {
  if (eventItemId === null || !deps.config.attendeeSync.shifts) return;
  try {
    await syncShifts(eventId, eventItemId, deps);
  } catch (err) {
    console.warn(`eventbrite-sync: shift subitems for event "${eventId}" not updated: ${err instanceof Error ? err.message : String(err)}`);
  }
}
