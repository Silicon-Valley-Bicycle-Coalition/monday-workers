import { describe, it, expect } from 'vitest';
import { parseFeedbackWebhookPayload, payloadShape, InvalidWebhookPayloadError } from './webhook';

describe('parseFeedbackWebhookPayload', () => {
  it('keeps only the item id, dropping any recipient or event name the caller sent (#66)', () => {
    const body = { itemId: 13089808285, itemName: 'Test Event', organizerEmail: 'victim@example.com', eventName: 'Spoofed' };
    expect(parseFeedbackWebhookPayload(body)).toEqual({ itemId: 13089808285 });
  });

  it("reads the item id from monday's event envelope", () => {
    const body = { event: { app: 'monday', type: 'update_column_value', boardId: 18395469629, pulseId: 13089808285, pulseName: 'Test Event', columnId: 'color_mm8rtt99' } };
    expect(parseFeedbackWebhookPayload(body)).toEqual({ itemId: 13089808285 });
  });

  it('prefers a flat itemId, and does not fall back to the envelope when it is malformed', () => {
    expect(parseFeedbackWebhookPayload({ itemId: 1, event: { pulseId: 2 } })).toEqual({ itemId: 1 });
    expect(() => parseFeedbackWebhookPayload({ itemId: '1', event: { pulseId: 2 } })).toThrow(InvalidWebhookPayloadError);
  });

  it.each([
    ['missing', {}],
    ['not an object', 'x'],
    ['an array', [{ pulseId: 1 }]],
    ['without a pulseId', { boardId: 1 }],
    ['with a string pulseId', { pulseId: '13089808285' }],
    ['with a zero pulseId', { pulseId: 0 }],
  ])('rejects an event that is %s', (_label, event) => {
    expect(() => parseFeedbackWebhookPayload({ event })).toThrow(InvalidWebhookPayloadError);
  });

  it.each([
    ['non-object body', 'not an object'],
    ['null body', null],
    ['array body', []],
  ])('rejects %s', (_label, body) => {
    expect(() => parseFeedbackWebhookPayload(body)).toThrow(InvalidWebhookPayloadError);
  });

  it.each([
    ['missing', undefined],
    ['a string', '13089808285'],
    ['fractional', 1.5],
    ['zero', 0],
    ['negative', -1],
    ['unsafe', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects an itemId that is %s', (_label, itemId) => {
    expect(() => parseFeedbackWebhookPayload({ itemId })).toThrow(InvalidWebhookPayloadError);
  });
});

describe('payloadShape', () => {
  it('names the keys of the body and of its event, never a value', () => {
    expect(payloadShape({ event: { pulseId: 'x', boardId: 1 }, other: 'a@b.org' })).toEqual({ keys: ['event', 'other'], eventKeys: ['pulseId', 'boardId'] });
  });

  it('drops key names that are not identifiers, and bounds the list', () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 1]));
    expect(payloadShape({ 'a@b.org': 1, 'has space': 1, ok: 1 }).keys).toEqual(['ok']);
    expect(payloadShape(many).keys).toHaveLength(30);
  });

  it('returns empty lists for a body that is not an object', () => {
    expect(payloadShape(null)).toEqual({ keys: [], eventKeys: [] });
    expect(payloadShape([1])).toEqual({ keys: [], eventKeys: [] });
  });
});
