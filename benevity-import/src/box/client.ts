import type { BoxDropoffConfig } from '../types';
import { readReportText, REPORT_FETCH_TIMEOUT_MS } from '../consumer/ingestUpload';

// Box API client for the Benevity drop-off folder (design: docs/superpowers/specs/
// 2026-12-10-benevity-box-dropoff-design.md). Plain fetch, no SDK. Logs nothing: file names carry
// amounts, so callers log file ids only.

export interface BoxFileInfo {
  id: string;
  name: string;
  parentId: string;
  versionId: string;
  size: number;
  // Changes with every new version: deleteFile's If-Match, so a delete never trashes a newer one.
  etag: string;
}

export class BoxApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly retryAfterSeconds: number | null,
  ) {
    super(message);
    this.name = 'BoxApiError';
  }
}

export interface BoxClient {
  /** null on 404. */
  getFile(fileId: string): Promise<BoxFileInfo | null>;
  /**
   * Capped at MAX_REPORT_LENGTH; throws ReportTooLargeError past it. With `versionId`, that version
   * rather than the current one, so a save landing mid-processing can't swap the content read.
   */
  downloadText(fileId: string, versionId?: string): Promise<string>;
  /** OPTIONS /files/content preflight: 409 means the name is taken. */
  nameExists(folderId: string, name: string): Promise<boolean>;
  uploadFile(folderId: string, name: string, bytes: Uint8Array): Promise<{ fileId: string }>;
  /** To Box's trash. A 404 counts as done; a 412 (If-Match no longer matches) throws BoxApiError. */
  deleteFile(fileId: string, versionEtag?: string): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 20_000;
// Refetch this long before the token expires, so a request never carries one about to lapse.
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

export class HttpBoxClient implements BoxClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly cfg: BoxDropoffConfig,
    private readonly creds: { clientId: string; clientSecret: string; enterpriseId: string },
    // Wrapped, not `fetch` itself: stored on the instance and called as a method, the bare global
    // gets the client as `this` and Workers throws "Illegal invocation".
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const response = await this.send(this.cfg.tokenUrl, REQUEST_TIMEOUT_MS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        box_subject_type: 'enterprise',
        box_subject_id: this.creds.enterpriseId,
      }).toString(),
    });
    if (!response.ok) throw await this.apiError(response, 'token request');
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token || typeof body.expires_in !== 'number') {
      throw new BoxApiError('Box token response malformed', response.status, null);
    }
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 - TOKEN_EXPIRY_MARGIN_MS };
    return body.access_token;
  }

  private async send(url: string, timeoutMs: number, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new Error(`box request timed out after ${timeoutMs} ms`);
      }
      throw err;
    }
  }

  // An authorised call to Box. A 401 drops the cached token so the next call refetches; this call
  // still fails (the queue retries), rather than looping in-process.
  private async call(url: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const token = await this.accessToken();
    const response = await this.send(url, timeoutMs, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
    });
    if (response.status === 401) this.token = null;
    return response;
  }

  private async apiError(response: Response, what: string): Promise<BoxApiError> {
    await response.body?.cancel();
    const raw = response.headers.get('Retry-After');
    const seconds = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
    return new BoxApiError(`box ${what}: HTTP ${response.status}`, response.status, seconds);
  }

  async getFile(fileId: string): Promise<BoxFileInfo | null> {
    const response = await this.call(`${this.cfg.apiUrl}/files/${encodeURIComponent(fileId)}?fields=id,name,parent,file_version,size,etag`);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) throw await this.apiError(response, 'get file');
    const f = (await response.json()) as {
      id: string;
      name: string;
      parent?: { id: string } | null;
      file_version?: { id: string } | null;
      size: number;
      etag?: string | null;
    };
    return { id: f.id, name: f.name, parentId: f.parent?.id ?? '', versionId: f.file_version?.id ?? '', size: f.size, etag: f.etag ?? '' };
  }

  async downloadText(fileId: string, versionId?: string): Promise<string> {
    // Box answers 302 with a short-lived download URL. Follow it by hand, without the token: the
    // download host is not Box's API and must not see the bearer credential.
    const version = versionId === undefined ? '' : `?version=${encodeURIComponent(versionId)}`;
    const first = await this.call(
      `${this.cfg.apiUrl}/files/${encodeURIComponent(fileId)}/content${version}`,
      { redirect: 'manual' },
      REPORT_FETCH_TIMEOUT_MS,
    );
    let response = first;
    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get('Location');
      await first.body?.cancel();
      if (!location) throw new BoxApiError('box download: redirect without Location', first.status, null);
      response = await this.send(location, REPORT_FETCH_TIMEOUT_MS, {});
    }
    if (!response.ok) throw await this.apiError(response, 'download');
    return readReportText(response);
  }

  async nameExists(folderId: string, name: string): Promise<boolean> {
    const response = await this.call(`${this.cfg.apiUrl}/files/content`, {
      method: 'OPTIONS',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parent: { id: folderId } }),
    });
    await response.body?.cancel();
    if (response.status === 409) return true;
    if (response.ok) return false;
    throw await this.apiError(response, 'preflight');
  }

  async uploadFile(folderId: string, name: string, bytes: Uint8Array): Promise<{ fileId: string }> {
    // `attributes` must precede `file` in the multipart body.
    const form = new FormData();
    form.append('attributes', JSON.stringify({ name, parent: { id: folderId } }));
    form.append('file', new Blob([bytes as Uint8Array<ArrayBuffer>]), name);
    const response = await this.call(`${this.cfg.uploadUrl}/files/content`, { method: 'POST', body: form });
    if (!response.ok) throw await this.apiError(response, 'upload');
    const body = (await response.json()) as { entries?: Array<{ id?: string }> };
    const id = body.entries?.[0]?.id;
    if (!id) throw new BoxApiError('box upload: response had no file id', response.status, null);
    return { fileId: id };
  }

  async deleteFile(fileId: string, versionEtag?: string): Promise<void> {
    const response = await this.call(`${this.cfg.apiUrl}/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: versionEtag ? { 'If-Match': versionEtag } : {},
    });
    await response.body?.cancel();
    if (response.ok || response.status === 404) return;
    throw await this.apiError(response, 'delete');
  }
}
