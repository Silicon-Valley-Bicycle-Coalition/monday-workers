import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { WEBHOOK_PATH, boxErrorReason, checkAddress, createRequest, formatWebhook, listWebhooks, loadBoxConfig, parseArgs } from './register-box-webhook.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const configDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'config');

test('parseArgs requires a known environment and rejects unknown flags', () => {
  assert.equal(parseArgs(['--env', 'production', '--dry-run']).dryRun, true);
  assert.throws(() => parseArgs([]), /--env/);
  assert.throws(() => parseArgs(['--env', 'dev']), /--env/);
  assert.throws(() => parseArgs(['--env', 'sandbox', '--nope']), /unknown/);
  assert.throws(() => parseArgs(['--env', 'sandbox', '--list', '--delete', '1']), /separate/);
  assert.throws(() => parseArgs(['--env', 'sandbox', '--delete', 'x']), /numeric/);
});

test('production config names the watched folder; an environment without a folder is refused', () => {
  assert.equal(loadBoxConfig('production', configDir).folderId, '73661757317');
  if (JSON.parse(readFileSync(join(configDir, 'sandbox.json'), 'utf8')).box === null) {
    assert.throws(() => loadBoxConfig('sandbox', configDir), /"box": null/);
  }
});

test('checkAddress takes only https URLs on the Box route', () => {
  assert.equal(checkAddress(`https://x.example${WEBHOOK_PATH}`), `https://x.example${WEBHOOK_PATH}`);
  assert.throws(() => checkAddress(undefined), /--address/);
  assert.throws(() => checkAddress(`http://x.example${WEBHOOK_PATH}`), /https/);
  assert.throws(() => checkAddress('https://x.example/other'), /must end in/);
  assert.throws(() => checkAddress(`https://x.example${WEBHOOK_PATH}?secret=1`), /no query/);
});

test('createRequest registers FILE.UPLOADED on the folder', () => {
  const request = createRequest({ apiUrl: 'https://api.box.com/2.0', folderId: '1' }, 'https://x.example/a');
  assert.deepEqual(request.body, { target: { id: '1', type: 'folder' }, address: 'https://x.example/a', triggers: ['FILE.UPLOADED'] });
});

test('boxErrorReason reads both the token endpoint and the API error shapes', () => {
  assert.equal(boxErrorReason({ error: 'invalid_grant', error_description: 'Grant credentials are invalid' }), 'invalid_grant: Grant credentials are invalid');
  assert.equal(boxErrorReason({ code: 'conflict', message: 'Webhook already exists' }), 'conflict: Webhook already exists');
  assert.equal(boxErrorReason(null), '');
});

test('listWebhooks reads each webhook by id, because the list holds no address', async () => {
  const api = 'https://api.box.com/2.0';
  const full = { id: '7', target: { id: '1', type: 'folder' }, triggers: ['FILE.UPLOADED'], address: `https://x.example${WEBHOOK_PATH}` };
  const bodies = { [`${api}/webhooks`]: { entries: [{ id: '7', target: { id: '1', type: 'folder' } }] }, [`${api}/webhooks/7`]: full };
  const seen = [];
  const hooks = await listWebhooks(api, async (url) => {
    seen.push(url);
    return bodies[url];
  });
  assert.deepEqual(seen, [`${api}/webhooks`, `${api}/webhooks/7`]);
  assert.equal(formatWebhook(hooks[0]), `7\tfolder 1\tFILE.UPLOADED\thttps://x.example${WEBHOOK_PATH}`);
  assert.deepEqual(await listWebhooks(api, async () => ({ entries: [] })), []);
});
