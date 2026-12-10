import { describe, it, expect, vi, afterEach } from 'vitest';
import { BoxApiError, HttpBoxClient } from './client';
import { MAX_REPORT_LENGTH, ReportTooLargeError } from '../consumer/ingestUpload';
import type { BoxDropoffConfig } from '../types';

const cfg: BoxDropoffConfig = {
  folderId: '100',
  platformLabel: 'Benevity',
  apiUrl: 'https://api.box.test/2.0',
  uploadUrl: 'https://upload.box.test/api/2.0',
  tokenUrl: 'https://api.box.test/oauth2/token',
};
const creds = { clientId: 'cid', clientSecret: 'secret', enterpriseId: 'ent1' };

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

// Answers the token endpoint itself; everything else goes to `handler`.
function stub(handler: Handler) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === cfg.tokenUrl) return json({ access_token: 'tok', expires_in: 3600 });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, apiCalls: () => calls.filter((c) => c.url !== cfg.tokenUrl) };
}

describe('HttpBoxClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls the global fetch without the client as `this` when no fetchImpl is given', async () => {
    const thisSeen: unknown[] = [];
    vi.stubGlobal('fetch', function (this: unknown, input: RequestInfo | URL) {
      thisSeen.push(this);
      return Promise.resolve(
        String(input) === cfg.tokenUrl
          ? json({ access_token: 'tok', expires_in: 3600 })
          : new Response('{}', { status: 404 }),
      );
    });
    expect(await new HttpBoxClient(cfg, creds).getFile('1')).toBeNull();
    expect(thisSeen).toHaveLength(2);
    for (const t of thisSeen) expect(t).not.toBeInstanceOf(HttpBoxClient);
  });

  it('fetches a CCG token once and reuses it', async () => {
    const s = stub(() => json({ id: '1', name: 'a.csv', parent: { id: '100' }, file_version: { id: 'v1' }, size: 3 }));
    const client = new HttpBoxClient(cfg, creds, s.fetchImpl);
    await client.getFile('1');
    await client.getFile('1');
    const tokenCalls = s.calls.filter((c) => c.url === cfg.tokenUrl);
    expect(tokenCalls).toHaveLength(1);
    const body = new URLSearchParams(String(tokenCalls[0]!.init.body));
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('cid');
    expect(body.get('client_secret')).toBe('secret');
    expect(body.get('box_subject_type')).toBe('enterprise');
    expect(body.get('box_subject_id')).toBe('ent1');
    expect((s.apiCalls()[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('getFile returns parentId, versionId and etag from parent.id, file_version.id and etag', async () => {
    const s = stub(() => json({ id: '1', name: 'a.csv', parent: { id: '100' }, file_version: { id: 'v9' }, size: 42, etag: '3' }));
    const info = await new HttpBoxClient(cfg, creds, s.fetchImpl).getFile('1');
    expect(info).toEqual({ id: '1', name: 'a.csv', parentId: '100', versionId: 'v9', size: 42, etag: '3' });
    expect(s.apiCalls()[0]!.url).toBe(`${cfg.apiUrl}/files/1?fields=id,name,parent,file_version,size,etag`);
  });

  it('getFile returns null on 404', async () => {
    const s = stub(() => new Response('{}', { status: 404 }));
    expect(await new HttpBoxClient(cfg, creds, s.fetchImpl).getFile('1')).toBeNull();
  });

  it('downloadText follows the redirect without sending the token to the download host', async () => {
    const s = stub((url) =>
      url.startsWith(cfg.apiUrl)
        ? new Response(null, { status: 302, headers: { location: 'https://dl.box.test/x' } })
        : new Response('a,b\n1,2\n'),
    );
    const text = await new HttpBoxClient(cfg, creds, s.fetchImpl).downloadText('1');
    expect(text).toBe('a,b\n1,2\n');
    const [first, second] = s.apiCalls();
    expect(first!.url).toBe(`${cfg.apiUrl}/files/1/content`);
    expect(first!.init.redirect).toBe('manual');
    expect(second!.url).toBe('https://dl.box.test/x');
    expect(JSON.stringify(second!.init.headers ?? {})).not.toContain('Bearer');
  });

  it('downloadText asks for the given version when one is passed', async () => {
    const s = stub((url) =>
      url.startsWith(cfg.apiUrl)
        ? new Response(null, { status: 302, headers: { location: 'https://dl.box.test/x' } })
        : new Response('a,b\n'),
    );
    await new HttpBoxClient(cfg, creds, s.fetchImpl).downloadText('1', '42');
    expect(s.apiCalls()[0]!.url).toBe(`${cfg.apiUrl}/files/1/content?version=42`);
  });

  it('downloadText refuses a body over 2 MB with ReportTooLargeError', async () => {
    const s = stub(() => new Response('x'.repeat(MAX_REPORT_LENGTH + 1)));
    await expect(new HttpBoxClient(cfg, creds, s.fetchImpl).downloadText('1')).rejects.toBeInstanceOf(ReportTooLargeError);
  });

  it('nameExists is true on 409 and false on 200', async () => {
    let status = 409;
    const s = stub(() => new Response(null, { status }));
    const client = new HttpBoxClient(cfg, creds, s.fetchImpl);
    expect(await client.nameExists('100', 'a.xlsx')).toBe(true);
    status = 200;
    expect(await client.nameExists('100', 'a.xlsx')).toBe(false);
    const call = s.apiCalls()[0]!;
    expect(call.init.method).toBe('OPTIONS');
    expect(call.url).toBe(`${cfg.apiUrl}/files/content`);
    expect(JSON.parse(String(call.init.body))).toEqual({ name: 'a.xlsx', parent: { id: '100' } });
  });

  it('uploadFile posts multipart with attributes {name, parent:{id}}', async () => {
    const s = stub(() => json({ entries: [{ id: '555' }] }, { status: 201 }));
    const out = await new HttpBoxClient(cfg, creds, s.fetchImpl).uploadFile('100', 'a.xlsx', new Uint8Array([1, 2, 3]));
    expect(out).toEqual({ fileId: '555' });
    const call = s.apiCalls()[0]!;
    expect(call.url).toBe(`${cfg.uploadUrl}/files/content`);
    expect(call.init.method).toBe('POST');
    const form = call.init.body as FormData;
    expect([...form.keys()]).toEqual(['attributes', 'file']);
    expect(JSON.parse(String(form.get('attributes')))).toEqual({ name: 'a.xlsx', parent: { id: '100' } });
    expect(((form.get('file') as File).size)).toBe(3);
  });

  it('deleteFile treats 404 as success and sends If-Match when given', async () => {
    const s = stub(() => new Response(null, { status: 404 }));
    const client = new HttpBoxClient(cfg, creds, s.fetchImpl);
    await expect(client.deleteFile('1', 'etag7')).resolves.toBeUndefined();
    const call = s.apiCalls()[0]!;
    expect(call.init.method).toBe('DELETE');
    expect((call.init.headers as Record<string, string>)['If-Match']).toBe('etag7');
  });

  it('deleteFile throws BoxApiError 412 when If-Match no longer matches (a newer version)', async () => {
    const s = stub(() => new Response('{}', { status: 412 }));
    const err = await new HttpBoxClient(cfg, creds, s.fetchImpl).deleteFile('1', 'etag7').catch((e) => e);
    expect(err).toBeInstanceOf(BoxApiError);
    expect((err as BoxApiError).httpStatus).toBe(412);
  });

  it('429 throws BoxApiError with retryAfterSeconds from Retry-After', async () => {
    const s = stub(() => new Response('{}', { status: 429, headers: { 'Retry-After': '17' } }));
    const err = await new HttpBoxClient(cfg, creds, s.fetchImpl).getFile('1').catch((e) => e);
    expect(err).toBeInstanceOf(BoxApiError);
    expect(err.httpStatus).toBe(429);
    expect(err.retryAfterSeconds).toBe(17);
  });

  it('a 401 clears the cached token so the next call refetches', async () => {
    let status = 401;
    const s = stub(() =>
      status === 401 ? new Response('{}', { status: 401 }) : json({ id: '1', name: 'a', parent: { id: '1' }, file_version: { id: 'v' }, size: 1 }),
    );
    const client = new HttpBoxClient(cfg, creds, s.fetchImpl);
    await expect(client.getFile('1')).rejects.toBeInstanceOf(BoxApiError);
    status = 200;
    await client.getFile('1');
    expect(s.calls.filter((c) => c.url === cfg.tokenUrl)).toHaveLength(2);
  });
});
