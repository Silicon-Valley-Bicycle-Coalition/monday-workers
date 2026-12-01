// The six stewardship emails (docs/runbooks/stewardship-emails.md): the layout, and the parser for
// their copy. The copy itself is Markdown, one file per email in ./copy (format: copy/README.md),
// so staff can read and propose changes to it without reading code. ./copy.ts loads those files
// into the Worker; scripts/build-stewardship-emails.mjs reads them from disk and renders previews
// with sample values into docs/email-branding/stewardship/. The layout follows docs/design-system
// (EmailLayout).
//
// No imports and strip-only TypeScript (no enums, namespaces or parameter properties): the script
// loads this file through Node's type stripping, which can't resolve extensionless imports.
// A whole HTML document, as member-portal's email layout: lang, viewport and a <style> for dark mode
// and narrow screens (clients that drop <style> still get the inline light styles).

export type StageKey = 'welcomeDayAfter' | 'welcome3Weeks' | 'renewal3Weeks' | 'renewal1Week' | 'renewalDayOf' | 'lapsed';

// Already formatted for display (see format.ts): lastGiftAmount like "$50.00" and memberUntil like
// "Aug 12, 2026" go in as given. Every value is escaped here.
export interface EmailValues {
  firstName: string;
  lastGiftAmount: string;
  memberUntil: string;
  unsubscribeUrl: string;
}

// The six emails in send order: what code relies on. Everything a reader sees is in ./copy.
export const STEWARDSHIP_STAGES: readonly { key: StageKey; slug: string; sequence: string }[] = [
  // `sequence` is the monday Sequence each email replaced (the lapsed email is new), and the name
  // the runbook and labels use.
  { key: 'welcomeDayAfter', slug: 'welcome-day-after', sequence: 'Welcome: day after' },
  { key: 'welcome3Weeks', slug: 'welcome-3-weeks', sequence: 'Welcome: 3 weeks' },
  { key: 'renewal3Weeks', slug: 'renewal-3-weeks', sequence: 'Renewal: 3 weeks before' },
  { key: 'renewal1Week', slug: 'renewal-1-week', sequence: 'Renewal: 1 week before' },
  { key: 'renewalDayOf', slug: 'renewal-day-of', sequence: 'Renewal: day of' },
  { key: 'lapsed', slug: 'lapsed', sequence: 'Lapsed: 1 week after' },
];

// Per-email sample values for the previews (the staff page and scripts/build-stewardship-emails.mjs),
// over the shared ones: the lapsed email goes after Member Until, so its sample date is in the past.
export const STAGE_SAMPLE_VALUES: Partial<Record<StageKey, Partial<EmailValues>>> = { lapsed: { memberUntil: 'Nov 20, 2026' } };

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  // The email's campaign name, as in its UTM tags and the Feedback-ID header.
  campaign: string;
}

// Copied from dtd-sync/src/email/escapeHtml.ts: trivial enough to duplicate rather than import.
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SITE = 'https://bikesiliconvalley.org';
// Hosted by member-portal, and the R2 bucket svbc-email-images.
const LOGO = 'https://member.bikesiliconvalley.org/email/logo.png';
const PHOTOS = 'https://images.bikesiliconvalley.org/email';
// The footer's social links, as on bikesiliconvalley.org's footer. PNG icons (few email clients
// render SVG), white on black circles, 96 px shown at 32. Facebook to TikTok are the website's own
// icons; the site shows a plain link icon for Eventbrite, so its mark comes from Simple Icons (CC0).
// Eventbrite ignores UTM tags; its own `aff` code credits visits and ticket sales to these emails.
const SOCIAL: readonly { name: string; href: string; icon: string }[] = [
  { name: 'Facebook', href: 'https://www.facebook.com/BikeSiliconValley', icon: 'social-facebook-4aa676db1f370523.png' },
  { name: 'Instagram', href: 'https://www.instagram.com/bikesiliconvalley/', icon: 'social-instagram-2b45bfe056675a37.png' },
  { name: 'LinkedIn', href: 'https://www.linkedin.com/company/silicon-valley-bicycle-coalition/', icon: 'social-linkedin-944d6efc8c79ccda.png' },
  { name: 'YouTube', href: 'https://www.youtube.com/channel/UCp3awtOgzavPIVLWfjKGA9Q', icon: 'social-youtube-28cacb5f11175702.png' },
  { name: 'TikTok', href: 'https://www.tiktok.com/@bikesiliconvalley', icon: 'social-tiktok-1cb5d1739b4ff929.png' },
  { name: 'Eventbrite', href: 'https://www.eventbrite.com/o/silicon-valley-bicycle-coalition-21763925459?aff=membership', icon: 'social-eventbrite-d911f0a2b4b9f201.png' },
];
const SOCIAL_ICONS = `<p style="margin:0 0 12px; font-size:0; line-height:0;">${SOCIAL.map(
  ({ name, href, icon }) =>
    `<a href="${href}" style="display:inline-block; margin:0 6px; text-decoration:none;"><img src="${PHOTOS}/${icon}" width="32" height="32" alt="${name}" style="display:block; width:32px; height:32px; border:0;"></a>`,
).join('')}</p>`;
// The plain-text version names each link instead.
const SOCIAL_TEXT = `<p>${SOCIAL.map(({ name, href }) => `<a href="${href}">${name}</a>`).join(' · ')}</p>`;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";
// Replaced with the email's own tags once it's rendered.
const UTM = '@UTM@';

const p = (text: string, margin = '0 0 16px'): string => `<p style="margin:${margin};">${text}</p>`;
const link = (url: string, text: string): string =>
  `<a class="em-link" href="${url}?${UTM}" style="color:#303030; text-decoration:underline; text-underline-offset:0.2em;">${text}</a>`;
const table = (style: string, body: string): string =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${style}">${body}</table>`;

// A sand box under an h2, so screen readers can jump between them.
const panel = (title: string, paragraphs: string[]): string => {
  const heading = `<h2 style="margin:0 0 12px; font-size:16px; line-height:1.5; font-weight:700;">${title}</h2>`;
  const body = heading + paragraphs.map((text, i) => p(text, i === paragraphs.length - 1 ? '0' : '0 0 12px')).join('');
  return table(
    'margin:0 0 24px;',
    `<tr><td class="em-panel em-text em-pad" style="background:#F0EBE8; border-radius:8px; padding:20px 24px; color:#303030; font-family:${FONT}; font-size:16px; line-height:1.5;">${body}</td></tr>`,
  );
};

const button = (url: string, text: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 32px;"><tr><td style="background:#FFC20E; border-radius:300px; text-align:center;"><a href="${url}?${UTM}" style="display:inline-block; padding:16px 20.8px; color:#000000; font-family:${FONT}; font-size:16px; font-weight:400; line-height:1.25; text-decoration:none;">${text}</a></td></tr></table>`;

// --- The copy format (copy/README.md) ---------------------------------------------------------

// The values an email may name as {{name}}; each is escaped before it goes in.
const PLACEHOLDERS = ['firstName', 'lastGiftAmount', 'memberUntil'] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];
const FRONT_MATTER = ['subject', 'preheader', 'campaign', 'photo', 'alt', 'headline'] as const;

type Block =
  | { type: 'p'; text: string }
  | { type: 'panel'; title: string; paragraphs: string[] }
  | { type: 'button'; text: string; url: string };

export interface StewardshipCopy {
  key: StageKey;
  slug: string;
  sequence: string;
  subject: string;
  // Plain text; may name a value as {{name}} (see preheaderText).
  preheader: string;
  campaign: string;
  photo: string;
  alt: string;
  headline: string;
  subhead: string;
  // A short hash of this email's copy file and the signature: changes whenever the words do. The
  // ledger and each timeline entry record it; the staff preview page shows it.
  version: string;
  // Which {{values}} the copy names, so a send can refuse one it can't fill.
  placeholders: Placeholder[];
  // The copy file as written, for the staff page.
  source: string;
  body: Block[];
  postscript: string[];
}

// How a value the preheader names reads where it isn't known (the staff page, a repaired send's
// timeline entry).
const PLACEHOLDER_NAMES: Record<Placeholder, string> = { firstName: 'first name', lastGiftAmount: 'last gift', memberUntil: 'Member Until' };

// An email's preview line as plain text (not escaped), its {{values}} filled from `values`, or shown
// as [Member Until] and the like where `values` is null or lacks one.
export function preheaderText(copy: Pick<StewardshipCopy, 'preheader'>, values: Partial<Record<Placeholder, string>> | null): string {
  return copy.preheader.replace(/\{\{([A-Za-z]+)\}\}/g, (_all, name: Placeholder) => values?.[name] ?? `[${PLACEHOLDER_NAMES[name]}]`);
}

export interface StewardshipCopySources {
  // Each email's Markdown, by slug.
  stages: Record<string, string>;
  // The sign-off every email ends with (copy/signature.md).
  signature: string;
}

// FNV-1a, 32-bit: a stable label for a version of the words, not a security measure.
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const fail = (file: string, message: string): never => {
  throw new Error(`stewardship copy ${file}: ${message}`);
};

// Inline Markdown: **bold**, [text](https://url) and {{placeholder}}. Text is escaped; a
// placeholder stays as a marker until render time. Lines in a paragraph are joined with a space,
// except after a trailing backslash, which is a line break.
function inline(file: string, raw: string, used: Set<Placeholder>): string {
  let text = raw
    .split('\n')
    .map((line) => line.trim())
    .reduce((out, line, i, lines) => out + line.replace(/\\$/, '') + (i === lines.length - 1 ? '' : line.endsWith('\\') ? '<br>' : ' '), '');
  text = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/&lt;br&gt;/g, '<br>');
  text = text.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (_all, name: string) => {
    if (!(PLACEHOLDERS as readonly string[]).includes(name)) fail(file, `unknown placeholder {{${name}}}; use ${PLACEHOLDERS.map((n) => `{{${n}}}`).join(', ')}`);
    used.add(name as Placeholder);
    return `@${name}@`;
  });
  text = text.replace(/\[([^\]]+)\]\(([^)\s]*)\)/g, (_all, label: string, url: string) => link(checkUrl(file, url), label));
  text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  if (/\*\*|\]\(|\{\{|\}\}/.test(text)) fail(file, `unfinished formatting in: ${raw.slice(0, 60)}`);
  return text;
}

function checkUrl(file: string, url: string): string {
  if (!/^https:\/\/[^\s?#"<>]+$/.test(url)) fail(file, `a link must be a plain https:// address without ? or # (tracking is added): ${url}`);
  return url;
}

// Blank-line-separated chunks; ::: lines open and close panels and the postscript.
function parseBody(file: string, body: string, used: Set<Placeholder>): { blocks: Block[]; postscript: string[] } {
  const blocks: Block[] = [];
  const postscript: string[] = [];
  let open: { type: 'panel'; title: string; paragraphs: string[] } | { type: 'postscript' } | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length === 0) return;
    const text = inline(file, para.join('\n'), used);
    para = [];
    if (open === null) blocks.push({ type: 'p', text });
    else if (open.type === 'panel') open.paragraphs.push(text);
    else postscript.push(text);
  };
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(':::')) {
      flush();
      const directive = trimmed.slice(3).trim();
      if (directive === '') {
        if (open === null) fail(file, 'a ::: closes nothing');
        if (open!.type === 'panel') {
          if (open!.paragraphs.length === 0) fail(file, `panel "${open!.title}" is empty`);
          blocks.push(open as Block);
        }
        open = null;
        continue;
      }
      if (open !== null) fail(file, `"::: ${directive}" inside another block; close it with ::: first`);
      const [kind, ...rest] = directive.split(/\s+/);
      const arg = directive.slice(kind!.length).trim();
      if (kind === 'panel') {
        if (arg === '') fail(file, '::: panel needs a title');
        open = { type: 'panel', title: inline(file, arg, used), paragraphs: [] };
      } else if (kind === 'postscript') {
        if (postscript.length > 0) fail(file, 'only one ::: postscript');
        open = { type: 'postscript' };
      } else if (kind === 'button') {
        const m = /^\[([^\]]+)\]\(([^)\s]*)\)$/.exec(arg);
        if (m === null) fail(file, '::: button takes one [text](https://url)');
        blocks.push({ type: 'button', text: inline(file, m![1]!, used), url: checkUrl(file, m![2]!) });
      } else {
        fail(file, `unknown block "::: ${rest.length === 0 ? kind : directive}"; use panel, button or postscript`);
      }
      continue;
    }
    if (trimmed === '') flush();
    else para.push(line);
  }
  flush();
  if (open !== null) fail(file, 'a block is not closed with :::');
  return { blocks, postscript };
}

function parseFile(file: string, source: string): { meta: Record<string, string>; body: string } {
  const text = source.replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (m === null) fail(file, 'must start with a --- block (subject, preheader, campaign, photo, alt, headline)');
  const meta: Record<string, string> = {};
  for (const line of m![1]!.split('\n')) {
    if (line.trim() === '') continue;
    const at = line.indexOf(':');
    if (at < 1) fail(file, `"${line}" is not "name: value"`);
    const key = line.slice(0, at).trim();
    if (key in meta) fail(file, `"${key}" appears twice`);
    meta[key] = line.slice(at + 1).trim();
  }
  for (const key of FRONT_MATTER) if (!meta[key]) fail(file, `"${key}" is missing`);
  for (const key of Object.keys(meta)) {
    if (!(FRONT_MATTER as readonly string[]).includes(key) && key !== 'subhead') fail(file, `unknown setting "${key}"`);
  }
  if (!/^[a-z0-9-]+$/.test(meta.campaign!)) fail(file, 'campaign must be lowercase letters, digits and dashes');
  if (!/^[A-Za-z0-9._-]+\.(jpg|png)$/.test(meta.photo!)) fail(file, 'photo must be a file name in the email images bucket');
  return { meta, body: m![2]! };
}

// Parses and checks every email's copy; throws on the first problem, naming the file.
export function parseStewardshipCopy(sources: StewardshipCopySources): StewardshipCopy[] {
  const signature = parseBody('signature.md', sources.signature, new Set());
  if (signature.blocks.some((b) => b.type !== 'p') || signature.postscript.length > 0) fail('signature.md', 'may only hold paragraphs');
  const campaigns = new Set<string>();
  return STEWARDSHIP_STAGES.map((stage) => {
    const file = `${stage.slug}.md`;
    const source = sources.stages[stage.slug];
    if (source === undefined) fail(file, 'is missing');
    const { meta, body } = parseFile(file, source!);
    if (campaigns.has(meta.campaign!)) fail(file, `campaign "${meta.campaign}" is used by another email`);
    campaigns.add(meta.campaign!);
    const used = new Set<Placeholder>();
    const parsed = parseBody(file, body, used);
    if (parsed.blocks.length === 0) fail(file, 'has no body');
    if (/\{\{|\*\*|\]\(/.test(meta.subject!)) fail(file, 'subject is plain text: no {{values}} or formatting');
    if (/\*\*|\]\(/.test(meta.preheader!)) fail(file, 'preheader is plain text: no formatting');
    // The preheader may name a value (the lapsed email's Member Until), kept as {{name}} until
    // render time (preheaderText).
    const preheader = meta.preheader!.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (_all, name: string) => {
      if (!(PLACEHOLDERS as readonly string[]).includes(name)) fail(file, `unknown placeholder {{${name}}} in preheader; use ${PLACEHOLDERS.map((n) => `{{${n}}}`).join(', ')}`);
      used.add(name as Placeholder);
      return `{{${name}}}`;
    });
    if (/\{\{|\}\}/.test(preheader.replace(/\{\{[A-Za-z]+\}\}/g, ''))) fail(file, `unfinished formatting in preheader: ${preheader.slice(0, 60)}`);
    return {
      ...stage,
      subject: meta.subject!,
      preheader,
      campaign: meta.campaign!,
      photo: meta.photo!,
      alt: meta.alt!,
      headline: meta.headline!,
      subhead: meta.subhead ?? '',
      version: hash(`${source}\n${sources.signature}`),
      placeholders: PLACEHOLDERS.filter((n) => used.has(n)),
      source: source!,
      body: [...parsed.blocks, ...signature.blocks.map((b, i, all) => (i === all.length - 1 && b.type === 'p' ? { ...b, last: true } : b))],
      postscript: parsed.postscript,
    };
  });
}

// A paragraph just before a panel or the button, or the signature's last line, gets more room.
function renderBlocks(blocks: Block[]): string {
  return blocks.map((block, i) => {
    if (block.type === 'panel') return panel(block.title, block.paragraphs);
    if (block.type === 'button') return button(block.url, block.text);
    const next = blocks[i + 1];
    const roomy = (block as { last?: boolean }).last === true || next?.type === 'panel' || next?.type === 'button';
    return p(block.text, roomy ? '0 0 24px' : '0 0 16px');
  }).join('');
}

// The HTML above as plain text: paragraphs and table rows become blank-line breaks, a link becomes
// "text (url)", and entities are decoded.
function toText(html: string): string {
  return html
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g, (_all, href: string, text: string) => `${text} (${href})`)
    .replace(/<br>/g, '\n')
    .replace(/<\/(p|tr|h1|h2)>/g, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Dark mode follows member-portal's email layout; !important beats the inline light styles. The gold
// band, button and black header keep their colours. Narrow screens get 16px side padding.
const STYLE = [
  '@media (prefers-color-scheme: dark) {',
  '.em-wrap { background: #171415 !important; }',
  '.em-card { background: #2b2628 !important; }',
  '.em-panel { background: #3a3436 !important; }',
  '.em-text, .em-text a.em-link { color: #F5F5F5 !important; }',
  '.em-muted, .em-muted a { color: #B8B8B8 !important; }',
  '}',
  '@media (max-width: 480px) {',
  '.em-pad { padding-left: 16px !important; padding-right: 16px !important; }',
  '}',
].join(' ');

// Renders one email for one person. `copy` is the parsed copy (./copy.ts in the Worker).
export function renderStewardshipEmail(copy: readonly StewardshipCopy[], stage: StageKey, values: EmailValues): RenderedEmail {
  const email = copy.find((candidate) => candidate.key === stage);
  if (email === undefined) throw new Error(`Unknown stewardship stage: ${stage}`);
  const v: EmailValues = {
    firstName: escapeHtml(values.firstName),
    lastGiftAmount: escapeHtml(values.lastGiftAmount),
    memberUntil: escapeHtml(values.memberUntil),
    unsubscribeUrl: escapeHtml(values.unsubscribeUrl),
  };
  const fill = (html: string): string => html.replace(/@(firstName|lastGiftAmount|memberUntil)@/g, (_all, name: Placeholder) => v[name]);
  const greeting = p(`Dear ${v.firstName === '' ? 'Friend' : v.firstName},`);
  const content = fill(greeting + renderBlocks(email.body));
  const quote = '<em>“Nothing compares to the simple pleasure of riding a bike.”</em><br><strong>— John F. Kennedy</strong>';
  const postscript = fill(email.postscript.map((text, i, all) => p(text, i === all.length - 1 ? '0' : '0 0 4px')).join(''));
  const footer = `<p style="margin:0 0 8px;">Silicon Valley Bicycle Coalition · <a href="${SITE}/?${UTM}" style="color:#666666;">bikesiliconvalley.org</a><br>95 South Market Street, Suite 648, San Jose, <span style="white-space:nowrap;">CA 95113</span><br>A 501(c)(3) nonprofit organization · <span style="white-space:nowrap;">EIN 77-0338658</span></p><p style="margin:0;"><a href="${v.unsubscribeUrl}" style="color:#666666;">Unsubscribe from member emails</a></p>`;
  const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const headline = esc(email.headline);
  const subhead = esc(email.subhead);

  const cell = (classes: string, style: string, inner: string): string =>
    `<tr><td class="${classes}" style="background:#FFFFFF; ${style} font-family:${FONT}; font-size:16px; line-height:1.5;">${inner}</td></tr>`;
  const rows = [
    `<tr><td style="background:#000000; padding:24px; text-align:center; border-radius:8px 8px 0 0;"><a href="${SITE}/?${UTM}"><img src="${LOGO}" width="235" height="90" alt="Silicon Valley Bicycle Coalition" style="display:block; margin:0 auto; max-width:235px; width:100%; height:auto; border:0;"></a></td></tr>`,
    `<tr><td style="background:#FFC20E; font-size:0; line-height:0;"><img src="${PHOTOS}/${email.photo}" width="560" alt="${escapeHtml(email.alt)}" style="display:block; width:100%; max-width:560px; height:auto; border:0;"></td></tr>`,
    `<tr><td class="em-pad" style="background:#FFC20E; color:#000000; padding:16px 24px; text-align:center; font-family:${FONT}; font-size:24px; line-height:1.3; font-weight:500;"><h1 style="margin:0; font-size:24px; line-height:1.3; font-weight:500;">${headline}</h1>${subhead ? `<p style="margin:0; font-size:16px; font-weight:400;">${subhead}</p>` : ''}</td></tr>`,
    cell('em-card em-text em-pad', 'color:#303030; padding:32px 24px 8px;', content),
    cell('em-card em-text em-pad', 'color:#303030; padding:0 24px 32px; text-align:center;', quote),
    postscript === '' ? '' : cell('em-card em-text em-pad', 'color:#303030; padding:0 24px 24px;', postscript),
    `<tr><td class="em-card em-muted em-pad" style="background:#FFFFFF; color:#666666; padding:16px 24px 32px; border-radius:0 0 8px 8px; text-align:center; font-family:${FONT}; font-size:12px; line-height:1.5;">${SOCIAL_ICONS}${footer}</td></tr>`,
  ].join('');
  const withUtm = (text: string): string =>
    text.replaceAll(UTM, `utm_source=membership&amp;utm_medium=email&amp;utm_campaign=${email.campaign}`);
  // Hidden preview text; the &zwnj;&nbsp; run keeps clients from padding the preview with body text.
  const preheaderHtml = esc(email.preheader).replace(/\{\{([A-Za-z]+)\}\}/g, (_all, name: Placeholder) => v[name]);
  const preheader = `<div style="display:none; max-height:0; overflow:hidden; mso-hide:all;">${preheaderHtml}${'&zwnj;&nbsp;'.repeat(60)}</div>`;
  const html = withUtm(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(email.subject)}</title><style>${STYLE}</style></head><body style="margin:0; padding:0;">${preheader}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="em-wrap" style="background:#F0EBE8;"><tr><td align="center" style="padding:24px 16px;">${table('max-width:560px;', rows)}</td></tr></table></body></html>`,
  );
  const text = toText(withUtm([`<p>${headline}${subhead ? ` ${subhead}` : ''}</p>`, content, `<p>${quote}</p>`, postscript, SOCIAL_TEXT, footer].join('')));
  return { subject: email.subject, html, text, campaign: email.campaign };
}
