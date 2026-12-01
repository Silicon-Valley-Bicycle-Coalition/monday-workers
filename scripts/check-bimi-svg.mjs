#!/usr/bin/env node
// Checks a BIMI logo against the SVG Tiny Portable/Secure profile (draft-svg-tiny-ps) that mail
// providers and certificate authorities require. Their own validators reject a file without saying
// much, so this checks the rules that trip people: the root attributes, a <title>, a square
// viewBox, no scripts, styles, images, links, animation or external references, and the 32 KiB cap.
// Not a full XML or schema validation. Runbook: docs/runbooks/bimi.md.
//
//   node scripts/check-bimi-svg.mjs                       # the repo copy (svbc-bimi.svg)
//   node scripts/check-bimi-svg.mjs path/to/logo.svg
//   node scripts/check-bimi-svg.mjs https://…/logo.svg    # the hosted copy: also no redirect, SVG content type
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 32 * 1024;
export const MAX_TITLE = 64;

const FORBIDDEN_ELEMENTS = [
  'script', 'style', 'image', 'foreignObject', 'a', 'use', 'switch', 'iframe', 'audio', 'video',
  'animate', 'animateColor', 'animateMotion', 'animateTransform', 'set', 'discard', 'handler', 'listener',
];

const attr = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`))?.[1];

// svg: the file's text. Returns one message per problem.
export function checkBimiSvg(svg) {
  const problems = [];
  const bytes = Buffer.byteLength(svg, 'utf8');
  if (bytes > MAX_BYTES) problems.push(`file is ${bytes} bytes; the limit is ${MAX_BYTES}`);

  const root = svg.match(/<svg\b[^>]*>/)?.[0];
  if (!root) return [...problems, 'no <svg> element'];
  if (attr(root, 'version') !== '1.2') problems.push('<svg> needs version="1.2"');
  if (attr(root, 'baseProfile') !== 'tiny-ps') problems.push('<svg> needs baseProfile="tiny-ps"');
  if (attr(root, 'xmlns') !== 'http://www.w3.org/2000/svg') problems.push('<svg> needs xmlns="http://www.w3.org/2000/svg"');
  for (const name of ['x', 'y']) if (attr(root, name) !== undefined) problems.push(`<svg> must not have a ${name} attribute`);

  const viewBox = attr(root, 'viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (!viewBox || viewBox.length !== 4 || viewBox.some(Number.isNaN)) problems.push('<svg> needs a viewBox');
  else if (viewBox[2] !== viewBox[3]) problems.push(`viewBox must be square (it is ${viewBox[2]} x ${viewBox[3]})`);

  const title = svg.match(/<title>([\s\S]*?)<\/title>/)?.[1].trim();
  if (!title) problems.push('needs a non-empty <title> (the organization name)');
  else if (title.length > MAX_TITLE) problems.push(`<title> is ${title.length} characters; keep it to ${MAX_TITLE}`);

  for (const el of FORBIDDEN_ELEMENTS) {
    if (new RegExp(`<${el}[\\s/>]`).test(svg)) problems.push(`<${el}> is not allowed`);
  }
  if (/\son[a-z]+\s*=/i.test(svg)) problems.push('event handler attributes (on…) are not allowed');
  if (/\s(?:class|style)\s*=/.test(svg)) problems.push('class and style attributes are not allowed; use presentation attributes (fill=…)');
  if (/\s(?:xlink:)?href\s*=\s*["'](?!#)/.test(svg)) problems.push('external references (href to anything but #id) are not allowed');
  if (/url\(\s*["']?(?!#)/.test(svg)) problems.push('url() references to anything but #id are not allowed');
  return problems;
}

// For the hosted copy: providers fetch the logo themselves and some refuse redirects.
// res: a fetch Response made with redirect: 'manual'.
export function checkResponse(res) {
  const problems = [];
  if (res.status !== 200) problems.push(`HTTP ${res.status}${res.headers.get('location') ? ` → ${res.headers.get('location')}` : ''}; serve the file directly, with no redirect`);
  const type = res.headers.get('content-type') ?? '';
  if (res.status === 200 && !type.startsWith('image/svg+xml')) problems.push(`content-type is "${type}"; it must be image/svg+xml`);
  return problems;
}

async function main() {
  const target = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'docs/design-system/assets/Logos/svbc-bimi.svg');
  let problems;
  if (/^https?:\/\//.test(target)) {
    if (!target.startsWith('https://')) {
      problems = ['the logo URL must be https'];
    } else {
      const res = await fetch(target, { redirect: 'manual' });
      problems = checkResponse(res);
      if (res.status === 200) problems.push(...checkBimiSvg(await res.text()));
    }
  } else {
    problems = checkBimiSvg(readFileSync(target, 'utf8'));
  }
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log(`ok: ${target} passes the SVG Tiny PS checks`);
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
