import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_BYTES, checkBimiSvg, checkResponse } from './check-bimi-svg.mjs';

const ROOT = '<svg version="1.2" baseProfile="tiny-ps" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">';
const svg = ({ root = ROOT, title = '<title>Example Org</title>', body = '<rect width="100" height="100" fill="#fff"/>' } = {}) =>
  `<?xml version="1.0"?>\n${root}${title}${body}</svg>`;

describe('checkBimiSvg', () => {
  it('passes a minimal valid file', () => {
    assert.deepEqual(checkBimiSvg(svg()), []);
  });

  it('passes the repo copy of the SVBC logo', () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs/design-system/assets/Logos/svbc-bimi.svg');
    assert.deepEqual(checkBimiSvg(readFileSync(path, 'utf8')), []);
  });

  it('flags a missing profile, version and namespace', () => {
    const p = checkBimiSvg(svg({ root: '<svg viewBox="0 0 100 100">' }));
    assert.equal(p.length, 3);
    assert.match(p.join('\n'), /version="1.2"/);
    assert.match(p.join('\n'), /tiny-ps/);
    assert.match(p.join('\n'), /xmlns/);
  });

  it('flags x and y on the root', () => {
    const p = checkBimiSvg(svg({ root: ROOT.replace('viewBox', 'x="0px" y="0px" viewBox') }));
    assert.deepEqual(p, ['<svg> must not have a x attribute', '<svg> must not have a y attribute']);
  });

  it('flags a missing or non-square viewBox', () => {
    assert.match(checkBimiSvg(svg({ root: ROOT.replace(' viewBox="0 0 100 100"', '') }))[0], /needs a viewBox/);
    assert.match(checkBimiSvg(svg({ root: ROOT.replace('0 0 100 100', '0 0 144 122') }))[0], /square/);
  });

  it('flags a missing, empty or long title', () => {
    assert.match(checkBimiSvg(svg({ title: '' }))[0], /<title>/);
    assert.match(checkBimiSvg(svg({ title: '<title> </title>' }))[0], /<title>/);
    assert.match(checkBimiSvg(svg({ title: `<title>${'x'.repeat(65)}</title>` }))[0], /65 characters/);
  });

  it('flags scripts, styles, images, links and animation', () => {
    for (const body of ['<script>x</script>', '<style>.a{}</style>', '<image href="#a"/>', '<a href="#a"/>', '<animate/>', '<foreignObject/>']) {
      assert.equal(checkBimiSvg(svg({ body })).length >= 1, true, body);
    }
  });

  it('flags class, style and event handler attributes', () => {
    assert.match(checkBimiSvg(svg({ body: '<rect class="st0"/>' }))[0], /class and style/);
    assert.match(checkBimiSvg(svg({ body: '<rect style="fill:red"/>' }))[0], /class and style/);
    assert.match(checkBimiSvg(svg({ body: '<rect onclick="x()"/>' }))[0], /event handler/);
  });

  it('flags external references but allows #id', () => {
    assert.deepEqual(checkBimiSvg(svg({ body: '<rect fill="url(#g)"/>' })), []);
    assert.match(checkBimiSvg(svg({ body: '<rect fill="url(https://x/g)"/>' }))[0], /url\(\)/);
  });

  it('flags a file over the size limit', () => {
    const p = checkBimiSvg(svg({ body: `<!--${'x'.repeat(MAX_BYTES)}-->` }));
    assert.match(p[0], /limit/);
  });

  it('matches whole element names, not prefixes', () => {
    assert.deepEqual(checkBimiSvg(svg({ body: '<settings/><abbr/><user/>' })), []);
  });
});

describe('checkResponse', () => {
  const res = (status, headers) => ({ status, headers: new Headers(headers) });
  it('passes a direct SVG response', () => {
    assert.deepEqual(checkResponse(res(200, { 'content-type': 'image/svg+xml' })), []);
  });
  it('flags a redirect', () => {
    assert.match(checkResponse(res(302, { location: 'https://cdn/x.svg' }))[0], /302 → https:\/\/cdn\/x.svg/);
  });
  it('flags the wrong content type', () => {
    assert.match(checkResponse(res(200, { 'content-type': 'application/octet-stream' }))[0], /image\/svg\+xml/);
  });
});
