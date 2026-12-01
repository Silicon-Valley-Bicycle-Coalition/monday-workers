import { describe, it, expect, vi, afterEach } from 'vitest';
import { sendFailureAlert, slackText } from './alert';

describe('sendFailureAlert', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs a Slack message with the source name and error', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(url).toBe('https://hooks.slack.com/services/test');
      const body = JSON.parse(init?.body as string);
      expect(body.text).toContain('Santa Clara');
      expect(body.text).toContain('3 consecutive fetch attempts');
      expect(body.text).not.toContain('days');
      expect(body.text).toContain('boom');
      return new Response('ok', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await sendFailureAlert('https://hooks.slack.com/services/test', 'santa-clara', 'Santa Clara', 3, 'boom');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds the POST with a timeout, since it is awaited on the .ics cache-MISS path', async () => {
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await sendFailureAlert('https://hooks.slack.com/services/test', 'santa-clara', 'Santa Clara', 3, 'boom');
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('logs rather than throws when the POST times out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(sendFailureAlert('https://hooks.slack.com/services/test', 'santa-clara', 'Santa Clara', 3, 'boom')).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Slack alert POST threw'));
    errorSpy.mockRestore();
  });

  it('skips the POST and logs when no webhook URL is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await sendFailureAlert('', 'santa-clara', 'Santa Clara', 3, 'boom');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Slack alert skipped'));
    errorSpy.mockRestore();
  });

  it('escapes Slack markup in the upstream error and cuts it short', async () => {
    let text = '';
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      text = (JSON.parse(init?.body as string) as { text: string }).text;
      return new Response('ok', { status: 200 });
    }));
    await sendFailureAlert('https://hooks.slack.com/services/test', 'santa-clara', 'Santa Clara', 3, `<!channel> <https://evil.test|click> & ${'x'.repeat(400)}`);
    expect(text).toContain('&lt;!channel&gt; &lt;https://evil.test|click&gt; &amp;');
    expect(text).not.toContain('<!channel>');
    expect(text.endsWith('…')).toBe(true);
    expect(slackText('a & b')).toBe('a &amp; b');
  });

  it('logs only the error class when the POST throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed for https://hooks.slack.com/services/SECRET'); }));
    await sendFailureAlert('https://hooks.slack.com/services/SECRET', 's', 'S', 3, 'boom');
    expect(String(error.mock.calls[0]![0])).toBe('svbc-calendars: Slack alert POST threw: TypeError');
    error.mockRestore();
  });
});
