import { describe, expect, it } from 'vitest';
import { InvalidWebhookPayloadError, parseBuildWebhookPayload, payloadShape } from './webhook';

describe('parseBuildWebhookPayload', () => {
  it("reads Monday's button recipe", () => {
    expect(parseBuildWebhookPayload({ event: { pulseId: 12, boardId: 34, userId: 5 } })).toEqual({ itemId: 12, boardId: 34 });
  });

  it('reads a flat item id with no board', () => {
    expect(parseBuildWebhookPayload({ itemId: 12 })).toEqual({ itemId: 12, boardId: null });
  });

  it('reads the recipe without a board id', () => {
    expect(parseBuildWebhookPayload({ event: { pulseId: 12 } })).toEqual({ itemId: 12, boardId: null });
  });

  it.each([null, [], 'x', {}, { itemId: '12' }, { itemId: -1 }, { event: { pulseId: 0 } }, { event: { pulseId: 1, boardId: 'b' } }])(
    'refuses %j',
    (body) => {
      expect(() => parseBuildWebhookPayload(body)).toThrow(InvalidWebhookPayloadError);
    },
  );
});

describe('payloadShape', () => {
  it('gives key names only, never values', () => {
    const shape = payloadShape({ event: { pulseName: 'Acme sponsors', pulseId: 'x' }, 'bad key!': 1 });
    expect(shape).toEqual({ keys: ['event'], eventKeys: ['pulseName', 'pulseId'] });
    expect(JSON.stringify(shape)).not.toContain('Acme');
  });
});
