// The signature page's logic, kept apart from the DOM (app.mjs) so Node can test it: the form's
// fields, form values to the details signature.mjs renders, a message per field, the plain-text
// clipboard copy, and reading back what the browser saved.
import { LIMITS, validateDetails } from './signature.mjs';

export const STORAGE_KEY = 'svbc-signature-details';

export const FIELDS = [
  { name: 'name', maxlength: LIMITS.name, label: 'Name', required: true, type: 'text', autocomplete: 'name' },
  { name: 'pronouns', maxlength: LIMITS.pronouns, label: 'Pronouns', required: false, type: 'text', autocomplete: 'off', hint: 'Like they/them' },
  { name: 'title', maxlength: LIMITS.title, label: 'Job title', required: true, type: 'text', autocomplete: 'organization-title' },
  { name: 'email', maxlength: LIMITS.email, label: 'Email', required: true, type: 'email', autocomplete: 'email', hint: 'The address you send from' },
  { name: 'phone', label: 'Phone', required: true, type: 'tel', autocomplete: 'tel-national', hint: 'Your Zoom number, or the main line 408-287-7259' },
  { name: 'ext', label: 'Extension', required: false, type: 'text', autocomplete: 'off', inputmode: 'numeric', hint: 'Digits only, like 200' },
  { name: 'meetingUrl', maxlength: LIMITS.meetingUrl, label: 'Meeting link', required: false, type: 'url', autocomplete: 'url', hint: 'A booking page, starting with https://' },
];

const NAMES = new Set(FIELDS.map((f) => f.name));

const REQUIRED = {
  name: 'Enter your name.',
  title: 'Enter your job title.',
  email: 'Enter the email address you send from.',
  phone: 'Enter a phone number.',
};
const INVALID = {
  email: "That doesn't look like an email address.",
  phone: 'Use a 10-digit US number, like 408-287-7259.',
  ext: 'Digits only, like 200.',
  meetingUrl: 'Paste the whole link, starting with https://.',
};

/** Form values (strings) to the details signature.mjs renders: trimmed, blank optional fields left out. */
export function detailsFromForm(values) {
  const details = {};
  for (const { name, required } of FIELDS) {
    const value = String(values?.[name] ?? '').trim();
    if (value || required) details[name] = value;
  }
  return details;
}

/** One message per field with a problem, written for the person filling in the form. */
export function formMessages(details) {
  const messages = {};
  for (const { field, message } of validateDetails(details)) {
    if (messages[field]) continue;
    messages[field] = (message.endsWith(' is required') ? REQUIRED[field] : INVALID[field]) ?? message;
  }
  return messages;
}

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&amp;': '&' };

// Drops everything between < and >, counting nesting, so a broken or nested tag ("<scr<b>ipt>")
// leaves nothing behind. A single regex pass can't promise that (CodeQL
// js/incomplete-multi-character-sanitization).
function stripTags(html) {
  let text = '';
  let depth = 0;
  for (const ch of html) {
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) text += ch;
  }
  return text;
}

/**
 * The text/plain version put on the clipboard beside the HTML, for apps that can't paste HTML.
 * Plain text only: never insert the result into a page as HTML.
 */
export function plainText(html) {
  return stripTags(html.replace(/<br\s*\/?>|<\/tr>|<div[^>]*>/gi, '\n'))
    .replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (e) => ENTITIES[e])
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** What the browser saved last visit, keeping only form fields with string values. Never throws. */
export function loadSaved(raw) {
  let saved;
  try {
    saved = JSON.parse(raw ?? '{}');
  } catch {
    return {};
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).filter(([key, value]) => NAMES.has(key) && typeof value === 'string'));
}
