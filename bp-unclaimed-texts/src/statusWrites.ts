// Writes outcomes back to Monday so staff see them on the boards, not only in Worker logs. Never
// throws: by the time these run a text has either gone out or definitely failed, and a write-back
// problem must not turn into a retry that texts a guest twice. Problems are logged instead.
import { mondayRequest, type TokenProvider } from './mondayApi';
import type { CheckInBoardConfig, EventBoardConfig } from './boards';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Sets the event's Unclaimed Texts column to Sent or Send Failed. */
export async function writeEventStatus(config: EventBoardConfig, token: TokenProvider, itemId: number, outcome: 'sent' | 'failed'): Promise<void> {
  const label = outcome === 'sent' ? config.sentLabel : config.failedLabel;
  try {
    await mondayRequest(
      token,
      `mutation ($boardId: ID!, $itemId: ID!, $columnId: String!, $value: String!) {
        change_simple_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: $value) { id }
      }`,
      { boardId: config.boardId, itemId: String(itemId), columnId: config.statusColumnId, value: label },
    );
  } catch (error) {
    console.error(JSON.stringify({ event: 'bp-unclaimed-event-status-failed', itemId, outcome, error: errorMessage(error) }));
  }
}

/** Marks one check-in Texted with today's date (in the venue's time zone, Pacific). */
export async function markTexted(config: CheckInBoardConfig, token: TokenProvider, checkInId: number, now: Date): Promise<void> {
  const date = now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  try {
    await mondayRequest(
      token,
      `mutation ($boardId: ID!, $itemId: ID!, $values: JSON!) {
        change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $values) { id }
      }`,
      {
        boardId: config.boardId,
        itemId: String(checkInId),
        values: JSON.stringify({ [config.bikeColumnId]: { label: config.textedLabel }, [config.textedAtColumnId]: { date } }),
      },
    );
  } catch (error) {
    console.error(JSON.stringify({ event: 'bp-unclaimed-checkin-status-failed', checkInId, error: errorMessage(error) }));
  }
}
