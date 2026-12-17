#!/usr/bin/env node
// Registers (or lists, or deletes) the Box webhook that tells the Worker a file was saved into the
// Benevity drop-off folder. Operator tool: one run per environment, after the Box app exists, its
// service account is a collaborator on the folder, and the Worker is deployed
// (runbook: docs/runbooks/benevity-box-dropoff.md).
//
// From the repo root, with the operator secrets in the keychain (it asks for its password):
//
//   node scripts/keychain-env.mjs run --env sandbox -- node benevity-import/scripts/register-box-webhook.mjs --env sandbox --dry-run
//   node scripts/keychain-env.mjs run --env production -- node benevity-import/scripts/register-box-webhook.mjs --env production
//   ... --env production --list
//   ... --env production --delete <webhook id>
//
// Reads BOX_CLIENT_ID, BOX_CLIENT_SECRET and BOX_ENTERPRISE_ID from the environment, and the
// webhook address from --address or BOX_WEBHOOK_ADDRESS (the Worker's Custom
// Domain: https://benevity.workers[.sandbox].bikesiliconvalley.org/webhooks/box/benevity-dropoff).
// The folder comes from config/svbc.json or config/sandbox.json (`box.folderId`); an environment
// whose `box` is null is refused. --dry-run prints the request and makes no network call.
// Prints webhook ids only, never a secret or a token. Box shows the signature keys only in its
// Developer Console (the app's Webhooks tab), where they are copied into the Worker's secrets.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEBHOOK_PATH = '/webhooks/box/benevity-dropoff';
const USAGE = `usage: register-box-webhook.mjs --env sandbox|production [--address <url>] [--dry-run | --list | --delete <webhook id>]`;
const ENVIRONMENTS = { sandbox: 'sandbox.json', production: 'svbc.json' };

export function parseArgs(argv) {
  const out = { env: undefined, address: undefined, dryRun: false, list: false, deleteId: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--env') out.env = value();
    else if (arg === '--address') out.address = value();
    else if (arg === '--delete') out.deleteId = value();
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--list') out.list = true;
    else throw new Error(`unknown argument "${arg}"`);
  }
  if (!Object.hasOwn(ENVIRONMENTS, out.env ?? '')) throw new Error('--env must be sandbox or production');
  if (out.list && out.deleteId !== undefined) throw new Error('--list and --delete are separate runs');
  if (out.deleteId !== undefined && !/^\d+$/.test(out.deleteId)) throw new Error('--delete needs the numeric webhook id');
  return out;
}

export function loadBoxConfig(env, configDir) {
  const config = JSON.parse(readFileSync(join(configDir, ENVIRONMENTS[env]), 'utf8'));
  if (!config.box) throw new Error(`config/${ENVIRONMENTS[env]} has "box": null, so ${env} has no drop-off folder yet; set it first (see the runbook)`);
  return config.box;
}

// The address Box will call. Box requires https, and the route must be the Worker's Box route.
export function checkAddress(address) {
  if (!address) throw new Error('give the webhook address with --address or BOX_WEBHOOK_ADDRESS (the Worker has no custom hostname)');
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error('the webhook address is not a URL');
  }
  if (url.protocol !== 'https:') throw new Error('the webhook address must be https');
  if (url.pathname !== WEBHOOK_PATH || url.search !== '') throw new Error(`the webhook address must end in ${WEBHOOK_PATH} with no query`);
  return url.toString();
}

export function createRequest(box, address) {
  return {
    method: 'POST',
    url: `${box.apiUrl}/webhooks`,
    body: { target: { id: box.folderId, type: 'folder' }, address, triggers: ['FILE.UPLOADED'] },
  };
}

// The token endpoint answers with error/error_description; the API answers with code/message.
// Neither carries a secret, and without them a 400 gives no hint of what to fix.
export function boxErrorReason(body) {
  return [body?.code ?? body?.error, body?.message ?? body?.error_description].filter(Boolean).join(': ');
}

// GET /webhooks returns mini webhook objects (id and target only), so each one is read again by id
// to get its address and triggers. getJson(url) returns the parsed body.
export async function listWebhooks(apiUrl, getJson) {
  const list = await getJson(`${apiUrl}/webhooks`);
  const hooks = [];
  for (const mini of list?.entries ?? []) hooks.push(await getJson(`${apiUrl}/webhooks/${mini.id}`));
  return hooks;
}

export function formatWebhook(hook) {
  return `${hook.id}\t${hook.target?.type} ${hook.target?.id}\t${(hook.triggers ?? []).join(',')}\t${hook.address ?? '(no address)'}`;
}

async function boxFetch(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // not JSON: report the status only
  }
  if (!res.ok) {
    const reason = boxErrorReason(body);
    throw new Error(`Box ${init.method ?? 'GET'} ${new URL(url).pathname}: HTTP ${res.status}${reason ? ` ${reason}` : ''}`);
  }
  return body;
}

async function accessToken(box, creds) {
  const body = await boxFetch(box.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      box_subject_type: 'enterprise',
      box_subject_id: creds.enterpriseId,
    }).toString(),
  });
  if (!body?.access_token) throw new Error('Box token response had no access_token');
  return body.access_token;
}

async function main(argv, environ) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    const box = loadBoxConfig(args.env, join(dirname(fileURLToPath(import.meta.url)), '..', 'config'));
    const mutating = !args.list && args.deleteId === undefined;
    const address = mutating ? checkAddress(args.address ?? environ.BOX_WEBHOOK_ADDRESS) : null;

    if (args.dryRun) {
      const request = args.list
        ? { method: 'GET', url: `${box.apiUrl}/webhooks` }
        : args.deleteId !== undefined
          ? { method: 'DELETE', url: `${box.apiUrl}/webhooks/${args.deleteId}` }
          : createRequest(box, address);
      console.log(`dry run (${args.env}); no request sent`);
      console.log(JSON.stringify({ ...request, headers: { Authorization: 'Bearer <redacted>' } }, null, 2));
      return 0;
    }

    const creds = { clientId: environ.BOX_CLIENT_ID, clientSecret: environ.BOX_CLIENT_SECRET, enterpriseId: environ.BOX_ENTERPRISE_ID };
    const missing = Object.entries({ BOX_CLIENT_ID: creds.clientId, BOX_CLIENT_SECRET: creds.clientSecret, BOX_ENTERPRISE_ID: creds.enterpriseId })
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length > 0) throw new Error(`not set in the environment: ${missing.join(', ')}`);

    const auth = { Authorization: `Bearer ${await accessToken(box, creds)}` };
    if (args.list) {
      const hooks = await listWebhooks(box.apiUrl, (url) => boxFetch(url, { headers: auth }));
      for (const hook of hooks) console.log(formatWebhook(hook));
      if (hooks.length === 0) console.log('no webhooks');
    } else if (args.deleteId !== undefined) {
      await boxFetch(`${box.apiUrl}/webhooks/${args.deleteId}`, { method: 'DELETE', headers: auth });
      console.log(`deleted webhook ${args.deleteId}`);
    } else {
      const { url, body } = createRequest(box, address);
      const created = await boxFetch(url, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      console.log(`created webhook ${created.id} on folder ${box.folderId} (${args.env})`);
    }
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
