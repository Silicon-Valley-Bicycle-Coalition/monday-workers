import type { TrackerList, VendorRow } from './types';

const MAX_PAGES_SHOWN = 3;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function link(url: string | null, text: string): string {
  if (!url) return escapeHtml(text);
  return `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
}

export function pagesText(pages: string[] | null): string {
  if (pages === null) return 'Every page';
  if (pages.length === 0) return '—';
  const shown = pages.slice(0, MAX_PAGES_SHOWN).map((p) => (p === '/' ? 'Home' : p));
  const more = pages.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

export function formatDate(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: timezone }).format(new Date(iso));
}

function vendorTable(rows: VendorRow[], caption: string): string {
  const body = rows
    .map((r) => {
      const optOut = r.vendor.optOut ? link(r.vendor.optOutUrl, r.vendor.optOut) : '—';
      const policy = r.vendor.policyUrl ? ` ${link(r.vendor.policyUrl, 'Privacy policy')}` : '';
      return (
        `<tr><th scope="row">${escapeHtml(r.vendor.name)}</th>` +
        `<td>${escapeHtml(r.vendor.purpose)}</td>` +
        `<td>${escapeHtml(pagesText(r.pages))}</td>` +
        `<td>${optOut}${policy}</td></tr>`
      );
    })
    .join('');
  return (
    `<table><caption>${escapeHtml(caption)}</caption>` +
    '<thead><tr><th scope="col">Service</th><th scope="col">What it does</th><th scope="col">Where</th><th scope="col">Your choices</th></tr></thead>' +
    `<tbody>${body}</tbody></table>`
  );
}

// Scoped to .svbc-trackers so it can sit inside a Squarespace page without touching the rest.
export const FRAGMENT_CSS =
  '.svbc-trackers table{width:100%;border-collapse:collapse;margin:0 0 2em}' +
  '.svbc-trackers caption{text-align:left;font-weight:700;font-size:1.2em;padding:0 0 .5em}' +
  '.svbc-trackers th,.svbc-trackers td{text-align:left;vertical-align:top;padding:.5em;border-bottom:1px solid #d9d9d9}' +
  '.svbc-trackers thead th{background:#000;color:#fff}' +
  '.svbc-trackers .svbc-checked{color:#4d4d4d;font-size:.9em}';

/** The list as an HTML fragment: inserted into the Squarespace shell page, or wrapped by standalonePage. */
export function renderFragment(list: TrackerList | null, timezone: string): string {
  if (!list) {
    return (
      `<section class="svbc-trackers"><style>${FRAGMENT_CSS}</style>` +
      '<p>We are checking our pages now. Please reload in a few minutes.</p></section>'
    );
  }
  const parts = [
    `<section class="svbc-trackers"><style>${FRAGMENT_CSS}</style>`,
    `<p class="svbc-checked">We last checked ${list.pageCount} pages of our site on ${escapeHtml(formatDate(list.scannedAt, timezone))}. This list updates by itself each week.</p>`,
    vendorTable(list.tracking, 'Tracking tags'),
  ];
  if (list.services.length) parts.push(vendorTable(list.services, 'Other services that load on our pages'));
  if (list.unknown.length) {
    const items = list.unknown
      .map((u) => `<li>${escapeHtml(u.host)} (${escapeHtml(pagesText(u.pages))})</li>`)
      .join('');
    parts.push(
      '<h3>Not yet reviewed</h3>' +
        '<p>Our weekly check found these services and we have not yet looked at what they do. We will add them to the tables above or remove them.</p>' +
        `<ul>${items}</ul>`,
    );
  }
  parts.push('</section>');
  return parts.join('');
}

/** A whole page, used when the Squarespace shell page isn't there (the sandbox, or before setup). */
export function standalonePage(fragment: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Tracking and third-party services | Silicon Valley Bicycle Coalition</title>' +
    '<style>body{margin:0;font-family:"Nunito Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:#000;background:#fff;line-height:1.5}' +
    'header{background:#000;color:#fff;padding:1em 1.5em;border-bottom:6px solid #ffc20e}main{max-width:60em;margin:0 auto;padding:1.5em}' +
    'a{color:#000}a:focus-visible{outline:3px solid #ffc20e}</style></head><body>' +
    '<header>Silicon Valley Bicycle Coalition</header><main><h1>Tracking and third-party services</h1>' +
    fragment +
    '</main></body></html>'
  );
}
