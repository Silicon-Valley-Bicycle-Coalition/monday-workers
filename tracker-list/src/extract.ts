// Pulls third-party URLs and tag IDs out of one page's HTML. Plain string work, no DOM: the
// scanner only needs the src/href of tags that load something, plus .js URLs and tag IDs inside
// inline scripts (where the Meta and Reddit pixel snippets load their code).

const TAG = /<(script|iframe|img|link|source|embed)\b([^>]*)>/gi;
// The end tag may carry spaces or junk before its `>` (`</script >`), as browsers allow.
const INLINE_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi;
const ATTR = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
// A quoted URL to a .js file inside inline script text (absolute or protocol-relative).
const SCRIPT_URL = /["'`]((?:https?:)?\/\/[^"'`\s]+?\.js(?:\?[^"'`\s]*)?)["'`]/gi;
const LINK_LOADS = new Set(['stylesheet', 'preload', 'modulepreload', 'icon']);

export interface PageFindings {
  /** Absolute URLs this page loads, query and fragment dropped. */
  urls: URL[];
  /** Text the tag-ID patterns run over: every loaded URL (query kept) and inline script bodies. */
  idText: string;
}

function attrs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of raw.matchAll(ATTR)) {
    out.set(m[1]!.toLowerCase(), decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return out;
}

// &amp; last, so "&amp;quot;" decodes once to "&quot;" and not on to a quote (CodeQL).
function decodeEntities(s: string): string {
  return s.replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function resolve(raw: string, base: URL): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || /^(data|javascript|blob|about|mailto|tel):/i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

export function extractFromHtml(html: string, pageUrl: URL): PageFindings {
  const urls: URL[] = [];
  const idParts: string[] = [];

  for (const m of html.matchAll(TAG)) {
    const tag = m[1]!.toLowerCase();
    const a = attrs(m[2] ?? '');
    let raw: string | undefined;
    if (tag === 'link') {
      const rel = (a.get('rel') ?? '').toLowerCase().split(/\s+/);
      if (!rel.some((r) => LINK_LOADS.has(r))) continue;
      raw = a.get('href');
    } else {
      raw = a.get('src') ?? a.get('data-src');
    }
    if (!raw) continue;
    const u = resolve(raw, pageUrl);
    if (!u) continue;
    idParts.push(u.href);
    urls.push(u);
  }

  for (const m of html.matchAll(INLINE_SCRIPT)) {
    const body = m[2] ?? '';
    if (!body.trim()) continue;
    idParts.push(body);
    for (const s of body.matchAll(SCRIPT_URL)) {
      const u = resolve(s[1]!, pageUrl);
      if (u) urls.push(u);
    }
  }

  for (const u of urls) {
    u.search = '';
    u.hash = '';
  }
  return { urls, idText: idParts.join('\n') };
}

/** Same-origin page paths listed in a sitemap.xml body. */
export function sitemapPaths(xml: string, origin: string): string[] {
  const base = new URL(origin);
  const out: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    try {
      const u = new URL(decodeEntities(m[1]!));
      if (u.hostname.replace(/^www\./, '') === base.hostname.replace(/^www\./, '')) out.push(u.pathname);
    } catch {
      // A malformed <loc> is skipped.
    }
  }
  return out;
}
