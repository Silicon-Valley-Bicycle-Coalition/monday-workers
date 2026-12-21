import { afterEach, describe, expect, it, vi } from 'vitest';
import { fillTextLink, zoomTextUrl, type TextLinkConfig } from './textLink';

const CONFIG: TextLinkConfig = {
  boardId: '18392985439',
  phoneColumnId: 'phone_col',
  linkColumnId: 'link_col',
  linkText: 'Text in Zoom',
};

// 555-01xx numbers are reserved for fiction, so no real person's number is in this file.
const PHONE = '+14085550100';

describe('zoomTextUrl', () => {
  it('keeps an E.164 number as is', () => {
    expect(zoomTextUrl(PHONE)).toBe('zoomphonesms://+14085550100');
  });

  it('takes a bare 10-digit number as US/Canada', () => {
    expect(zoomTextUrl('(408) 555-0100')).toBe('zoomphonesms://+14085550100');
  });

  it('puts a + in front of any other bare number', () => {
    expect(zoomTextUrl('14085550100')).toBe('zoomphonesms://+14085550100');
    expect(zoomTextUrl('442079460000')).toBe('zoomphonesms://+442079460000');
  });

  it('returns null for a blank phone', () => {
    expect(zoomTextUrl('')).toBeNull();
    expect(zoomTextUrl('  -  ')).toBeNull();
  });
});

function item({ board = CONFIG.boardId, phone = PHONE as string | null, link = null as string | null } = {}) {
  return {
    board: { id: board },
    column_values: [
      { id: CONFIG.phoneColumnId, value: phone === null ? null : JSON.stringify({ phone, countryShortName: 'US' }) },
      { id: CONFIG.linkColumnId, value: link === null ? null : JSON.stringify({ url: link, text: 'Text in Zoom' }) },
    ],
  };
}

function stubMonday(items: unknown[]) {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(init.body as string) as { query: string };
    const data = query.trim().startsWith('mutation') ? { change_column_value: { id: '1' } } : { items };
    return new Response(JSON.stringify({ data }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const variablesOf = (fetchMock: ReturnType<typeof stubMonday>, call: number) =>
  JSON.parse((fetchMock.mock.calls[call] as unknown as [string, RequestInit])[1].body as string).variables;

describe('fillTextLink', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes the Zoom link when the item has a phone and no link', async () => {
    const fetchMock = stubMonday([item()]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'written' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(variablesOf(fetchMock, 0)).toEqual({ itemIds: ['42'], columnIds: ['phone_col', 'link_col'] });
    const write = variablesOf(fetchMock, 1);
    expect(write).toMatchObject({ boardId: CONFIG.boardId, itemId: '42', columnId: 'link_col' });
    expect(JSON.parse(write.value)).toEqual({ url: 'zoomphonesms://+14085550100', text: 'Text in Zoom' });
  });

  it('rewrites the link when the phone changed', async () => {
    const fetchMock = stubMonday([item({ link: 'zoomphonesms://+14085550199' })]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'written' });
    expect(JSON.parse(variablesOf(fetchMock, 1).value).url).toBe('zoomphonesms://+14085550100');
  });

  it('writes nothing when the link already matches (a replayed webhook, or its own write)', async () => {
    const fetchMock = stubMonday([item({ link: 'zoomphonesms://+14085550100' })]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'unchanged' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('clears the link when the phone was removed', async () => {
    const fetchMock = stubMonday([item({ phone: null, link: 'zoomphonesms://+14085550100' })]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'cleared' });
    expect(JSON.parse(variablesOf(fetchMock, 1).value)).toEqual({});
  });

  it('writes nothing when there is neither a phone nor a link', async () => {
    const fetchMock = stubMonday([item({ phone: null })]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'unchanged' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an item on another board', async () => {
    const fetchMock = stubMonday([item({ board: '999' })]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'wrong-board' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports an item the token cannot see', async () => {
    stubMonday([]);
    expect(await fillTextLink(CONFIG, 'token', 42)).toEqual({ kind: 'not-found' });
  });

  it('throws on a Monday API failure, so the webhook can be retried', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 503 })));
    await expect(fillTextLink(CONFIG, 'token', 42)).rejects.toThrow('HTTP 503');
  });
});
