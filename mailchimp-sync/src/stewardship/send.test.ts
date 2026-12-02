import { describe, it, expect, vi } from 'vitest';
import { sendStewardshipEmail } from './send';
import type { StewardshipConfig } from '../types';

const email: StewardshipConfig['email'] = {
  from: 'membership@bikesiliconvalley.org',
  fromName: 'Silicon Valley Bicycle Coalition',
  replyTo: 'membership@bikesiliconvalley.org',
  unsubscribeBaseUrl: 'https://email.bikesiliconvalley.org',
  sandboxSink: null,
};
const rendered = { subject: 'Hello', html: '<p>Hi</p>', text: 'Hi', campaign: 'membership-renewal-3wk' };
const url = 'https://email.bikesiliconvalley.org/unsubscribe?t=abc';

function fakeBinding() {
  return { send: vi.fn().mockResolvedValue({ messageId: 'id' }) };
}

describe('sendStewardshipEmail', () => {
  it('sends one message with the configured sender, reply-to and both parts', async () => {
    const binding = fakeBinding();
    await sendStewardshipEmail(binding, email, 'member@example.org', rendered, url);
    expect(binding.send).toHaveBeenCalledTimes(1);
    const sent = binding.send.mock.calls[0]![0] as EmailMessageBuilder;
    expect(sent.to).toBe('member@example.org');
    expect(sent.from).toEqual({ email: 'membership@bikesiliconvalley.org', name: 'Silicon Valley Bicycle Coalition' });
    expect(sent.replyTo).toBe('membership@bikesiliconvalley.org');
    expect(sent.subject).toBe('Hello');
    expect(sent.html).toBe('<p>Hi</p>');
    expect(sent.text).toBe('Hi');
  });

  it('sets the one-click unsubscribe headers', async () => {
    const binding = fakeBinding();
    await sendStewardshipEmail(binding, email, 'member@example.org', rendered, url);
    const sent = binding.send.mock.calls[0]![0] as EmailMessageBuilder;
    expect(sent.headers?.['List-Unsubscribe']).toBe(`<${url}>`);
    expect(sent.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  // Email Service generates Feedback-ID itself and rejects the whole send (E_VALIDATION_ERROR) when
  // a message sets it: production's first run, 2026-12-01, lost all 100 sends that way.
  it('sets only headers Email Service accepts: no Feedback-ID', async () => {
    const binding = fakeBinding();
    await sendStewardshipEmail(binding, email, 'member@example.org', rendered, url);
    const sent = binding.send.mock.calls[0]![0] as EmailMessageBuilder;
    expect(Object.keys(sent.headers ?? {}).sort()).toEqual(['List-Unsubscribe', 'List-Unsubscribe-Post']);
  });

  it('takes sender values from config, not source', async () => {
    const binding = fakeBinding();
    await sendStewardshipEmail(binding, { ...email, from: 'a@example.org', fromName: 'Other', replyTo: 'b@example.org' }, 'm@example.org', rendered, url);
    const sent = binding.send.mock.calls[0]![0] as EmailMessageBuilder;
    expect(sent.from).toEqual({ email: 'a@example.org', name: 'Other' });
    expect(sent.replyTo).toBe('b@example.org');
  });

  it("returns the provider's message id, or null when there is none", async () => {
    expect(await sendStewardshipEmail(fakeBinding(), email, 'member@example.org', rendered, url)).toBe('id');
    for (const result of [{ messageId: '' }, {}, undefined]) {
      const binding = { send: vi.fn().mockResolvedValue(result) };
      expect(await sendStewardshipEmail(binding as unknown as SendEmail, email, 'member@example.org', rendered, url)).toBeNull();
    }
  });

  it('lets a send failure propagate for the caller to classify', async () => {
    const binding = { send: vi.fn().mockRejectedValue(Object.assign(new Error('x'), { code: 'E_RATE_LIMIT_EXCEEDED' })) };
    await expect(sendStewardshipEmail(binding, email, 'm@example.org', rendered, url)).rejects.toThrow('x');
  });
});
