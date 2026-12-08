import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const PUBLIC = new URL('../public/', import.meta.url);
const read = (name) => readFileSync(new URL(name, PUBLIC), 'utf8');
const files = readdirSync(PUBLIC, { recursive: true }).map(String);
const IMAGES = 'https://images.bikesiliconvalley.org/';

// Every address the page loads: same-origin (relative) or the hosted signature images. HTML loads
// through src and <link href>, CSS through url(), modules through import and fetch. (The signature's
// own <a href> links in signature.mjs are links in the copied HTML, not loads.)
const all = (text, re) => [...text.matchAll(re)].map((m) => m[1]);
const loads = (file, text) =>
  file.endsWith('.html') ? [...all(text, /\bsrc="([^"]*)"/g), ...all(text, /<link\b[^>]*\bhref="([^"]*)"/g)]
  : file.endsWith('.css') ? all(text, /url\(\s*['"]?([^'")]+)/g)
  : [...all(text, /^\s*(?:import|export)\b[^'"]*from\s*['"]([^'"]+)['"]/gm), ...all(text, /\bfetch\(\s*['"`]([^'"`]+)/g)];

test('the page loads only its own files and the hosted signature images', () => {
  const sources = { 'index.html': read('index.html') };
  for (const f of files.filter((f) => /\.(css|mjs)$/.test(f))) sources[f] = read(f);
  for (const [file, text] of Object.entries(sources)) {
    assert.doesNotMatch(text, /fonts\.(googleapis|gstatic)\.com/, file);
    for (const address of loads(file, text)) {
      assert.ok(!/^[a-z]+:|^\/\//i.test(address) || address.startsWith(IMAGES), `${file} loads ${address}`);
    }
  }
});

test('the page is in English, has one heading 1 and loads its script as a module', () => {
  const html = read('index.html');
  assert.match(html, /<html lang="en">/);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.match(html, /<script type="module" src="app\.mjs"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="fonts\/fonts\.css">/);
});

test('the page has a Copy button for each signature and the Gmail steps', () => {
  const html = read('index.html');
  assert.match(html, /data-copy="full"/);
  assert.match(html, /data-copy="reply"/);
  assert.match(html, /Signature defaults/);
  assert.match(html, /Save Changes/);
});

test('the page reads the template from the API, not from a file beside it', () => {
  assert.equal(existsSync(new URL('template.json', PUBLIC)), false);
  for (const f of files.filter((f) => /\.(css|mjs|html)$/.test(f) && f !== 'signature.mjs')) {
    assert.doesNotMatch(read(f), /campaign\.json|template\.json/, f);
  }
  assert.match(read('app.mjs'), /fetch\(\s*'api\/template'/);
});

test('the page has a status element for the template change notice', () => {
  assert.match(read('index.html'), /<p\b[^>]*\bid="change-notice"[^>]*\brole="status"|<p\b[^>]*\brole="status"[^>]*\bid="change-notice"/);
});
