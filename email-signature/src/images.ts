import type { ImageRow } from './store';

// The size an image shows at: half its pixels (a 2x image), at most 300 wide, aspect kept.
export function displaySize(width: number, height: number): { width: number; height: number } {
  const w = Math.round(Math.min(width / 2, 300));
  return { width: w, height: Math.round((height * w) / width) };
}

// An image is allowed only if it is one of the uploaded ones (of the right kind), shown at its
// display size. Tolerates a malformed template: validateTemplate reports that.
export function templateImageProblems(template: unknown, lookup: (url: string) => ImageRow | null): string[] {
  const problems: string[] = [];
  const t = (template && typeof template === 'object' ? template : {}) as Record<string, any>;
  const check = (url: unknown, kind: ImageRow['kind'], path: string, owner: string, w: unknown, h: unknown) => {
    if (typeof url !== 'string' || url === '') return; // required-ness is validateTemplate's
    const row = lookup(url);
    if (!row || row.kind !== kind) {
      problems.push(`"template.${path}" must be an uploaded image`);
      return;
    }
    const want = displaySize(row.width, row.height);
    if (w !== want.width || h !== want.height) problems.push(`"template.${owner}" size must be ${want.width} × ${want.height}, the image's display size`);
  };
  const logo = t.logo && typeof t.logo === 'object' ? t.logo : {};
  check(logo.url, 'logo', 'logo.url', 'logo', logo.width, logo.height);
  const c = t.campaign && typeof t.campaign === 'object' ? t.campaign : {};
  check(c.bannerUrl, 'banner', 'campaign.bannerUrl', 'campaign', c.bannerWidth, c.bannerHeight);
  return problems;
}

export const lookupIn = (images: ImageRow[]) => (url: string): ImageRow | null => images.find((i) => i.url === url) ?? null;

export type ImageType = 'image/png' | 'image/jpeg';
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

// The pixel size from the file's own header, no library: a PNG's IHDR (width at byte 16, height at
// 20) or a JPEG's start-of-frame marker. null for anything else, bytes that aren't the declared
// type, truncated files and zero sizes.
export function imageSize(bytes: Uint8Array, contentType: string): { width: number; height: number } | null {
  let size: { width: number; height: number } | null = null;
  if (contentType === 'image/png') size = pngSize(bytes);
  else if (contentType === 'image/jpeg') size = jpegSize(bytes);
  return size && size.width > 0 && size.height > 0 ? size : null;
}

function pngSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 24 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) return null;
  if (b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null; // "IHDR"
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  const at = (n: number) => b[n] ?? 0;
  if (b.length < 4 || at(0) !== 0xff || at(1) !== 0xd8) return null;
  let i = 2;
  while (i + 3 < b.length) {
    if (at(i) !== 0xff) return null;
    const marker = at(i + 1);
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    // Start-of-frame markers (not DHT 0xc4, JPG 0xc8 or DAC 0xcc) carry the size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 8 >= b.length) return null;
      return { height: (at(i + 5) << 8) | at(i + 6), width: (at(i + 7) << 8) | at(i + 8) };
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end or scan data before any frame header
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2; // standalone markers have no length
      continue;
    }
    i += 2 + ((at(i + 2) << 8) | at(i + 3));
  }
  return null;
}

// email/signature-<kind>-<first 16 hex of the SHA-256>.<png|jpg>: the same bytes are the same key.
export function imageKey(kind: ImageRow['kind'], sha256hex: string, contentType: string): string {
  return `email/signature-${kind}-${sha256hex.slice(0, 16)}.${contentType === 'image/jpeg' ? 'jpg' : 'png'}`;
}

// The only keys the sandbox serves, and the only ones an upload can produce.
export const SERVED_KEY = /^email\/signature-(banner|logo)-[0-9a-f]{16}\.(png|jpg)$/;
