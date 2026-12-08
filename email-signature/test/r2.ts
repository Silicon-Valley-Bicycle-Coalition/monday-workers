// An in-memory R2Bucket-shaped fake for tests that run in Node. Only the surface the Worker uses:
// put (honouring onlyIf.etagDoesNotMatch: '*', which makes a put on an existing key return null
// and leave the object alone) and get. Every call is recorded, so a test can assert what was (and
// was never) sent: delete is deliberately absent, so a Worker that calls it throws.
export interface PutCall {
  key: string;
  options: Record<string, any> | undefined;
  bytes: number;
}

interface Stored {
  bytes: Uint8Array<ArrayBuffer>;
  httpMetadata: { contentType?: string; cacheControl?: string };
}

export function createR2() {
  const objects = new Map<string, Stored>();
  const puts: PutCall[] = [];
  const gets: string[] = [];
  const bucket = {
    async put(key: string, value: ArrayBuffer | Uint8Array, options?: Record<string, any>) {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      puts.push({ key, options, bytes: bytes.byteLength });
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      objects.set(key, { bytes: new Uint8Array(bytes), httpMetadata: { ...(options?.httpMetadata ?? {}) } });
      return { key, size: bytes.byteLength };
    },
    async get(key: string) {
      gets.push(key);
      const o = objects.get(key);
      if (!o) return null;
      return {
        key,
        size: o.bytes.byteLength,
        httpMetadata: o.httpMetadata,
        body: new Response(new Blob([o.bytes])).body,
        writeHttpMetadata(headers: Headers) {
          if (o.httpMetadata.contentType) headers.set('Content-Type', o.httpMetadata.contentType);
          if (o.httpMetadata.cacheControl) headers.set('Cache-Control', o.httpMetadata.cacheControl);
        },
      };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects, puts, gets };
}
