// The parsed URL's href, never the raw string: the parser drops tabs and line breaks, so nothing
// from a source feed can break a line in the .ics output.
export function toValidUrl(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}
