import { describe, it, expect, vi } from 'vitest';
import { validateLetterWebhookBody } from './validateLetterWebhook';

describe('validateLetterWebhookBody', () => {
  it('extracts the donor item id from a numeric pulseId', () => {
    expect(validateLetterWebhookBody({ event: { type: 'update_column_value', pulseId: 555, boardId: 18427756119 } }, 18427756119)).toEqual({
      donorItemId: '555',
    });
  });

  it('extracts the donor item id from a string pulseId', () => {
    expect(validateLetterWebhookBody({ event: { pulseId: '555' } }, 18427756119)).toEqual({ donorItemId: '555' });
  });

  it('throws when the body is not an object', () => {
    expect(() => validateLetterWebhookBody('nope', 1)).toThrow('webhook body is not an object');
  });

  it('throws when there is no event object', () => {
    expect(() => validateLetterWebhookBody({}, 1)).toThrow('webhook body has no "event" object');
  });

  it('throws when the event has no pulseId', () => {
    expect(() => validateLetterWebhookBody({ event: { type: 'update_column_value' } }, 1)).toThrow('webhook event has no pulseId');
  });

  it('refuses a delivery that names another board, as a number or a string', () => {
    expect(() => validateLetterWebhookBody({ event: { pulseId: 555, boardId: 99 } }, 18427756119)).toThrow('not for the Donors board');
    expect(() => validateLetterWebhookBody({ event: { pulseId: 555, boardId: '99' } }, 18427756119)).toThrow('not for the Donors board');
    expect(validateLetterWebhookBody({ event: { pulseId: 555, boardId: '18427756119' } }, 18427756119)).toEqual({ donorItemId: '555' });
  });

  it('accepts a delivery with no boardId, and says so in the log', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(validateLetterWebhookBody({ event: { pulseId: 555 } }, 18427756119)).toEqual({ donorItemId: '555' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no boardId'));
    warn.mockRestore();
  });

  it('skips the board check while the Donors board is not configured', () => {
    expect(validateLetterWebhookBody({ event: { pulseId: 555, boardId: 99 } }, null)).toEqual({ donorItemId: '555' });
  });
});
