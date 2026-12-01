import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BROKER,
  EXPECTED,
  SANDBOX_BROKER,
  checkBindings,
  checkUnlistedBrokerServices,
  configPathFor,
  loadAllConfigs,
  loadConfigs,
} from './check-monday-auth-bindings.mjs';

const bind = (service, entrypoint) => ({ services: [{ binding: 'OTHER', service: 'x' }, { binding: 'MONDAY_AUTH', service, entrypoint }] });
const correct = () =>
  Object.fromEntries(Object.entries(EXPECTED).map(([worker, entrypoint]) => [
    worker,
    { ...bind(BROKER, entrypoint), env: { sandbox: bind(SANDBOX_BROKER, entrypoint) } },
  ]));

describe('checkBindings', () => {
  it('passes when every Worker binds its entrypoint in both environments', () => {
    assert.deepEqual(checkBindings(correct()), []);
  });
  it('flags a Worker bound to the wrong entrypoint', () => {
    const configs = correct();
    configs['monday-backup'].services[1].entrypoint = 'SyncToken';
    const problems = checkBindings(configs);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /monday-backup \(production\).*"SyncToken", expected "ReadOnlyToken"/);
  });
  it('flags a sandbox env bound to production monday-auth', () => {
    const configs = correct();
    configs['funraise-sync'].env.sandbox.services[1].service = BROKER;
    const problems = checkBindings(configs);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /funraise-sync \(sandbox\).*"svbc-monday-auth", expected "svbc-monday-auth-sandbox"/);
  });
  it('flags production bound to the sandbox broker', () => {
    const configs = correct();
    configs['eventbrite-sync'].services[1].service = SANDBOX_BROKER;
    assert.match(checkBindings(configs)[0], /eventbrite-sync \(production\).*expected "svbc-monday-auth"/);
  });
  it('flags a Worker with no MONDAY_AUTH binding', () => {
    const configs = correct();
    delete configs['member-portal'].services;
    delete configs['report-digests'].env.sandbox.services;
    assert.deepEqual(checkBindings(configs), [
      'member-portal (production): no MONDAY_AUTH service binding',
      'report-digests (sandbox): no MONDAY_AUTH service binding',
    ]);
  });
  it('flags a Worker whose config is missing, and a config not in EXPECTED', () => {
    const configs = correct();
    delete configs['quickbooks-sync'];
    configs['new-worker'] = configs['eventbrite-sync'];
    const problems = checkBindings(configs);
    assert.ok(problems.some((p) => p.startsWith('quickbooks-sync: no Wrangler config')));
    assert.ok(problems.some((p) => p.startsWith('new-worker: not in EXPECTED')));
  });
});

describe('checkUnlistedBrokerServices', () => {
  const listed = () =>
    Object.fromEntries(Object.entries(EXPECTED).map(([worker, entrypoint]) => [
      configPathFor(worker),
      { ...bind(BROKER, entrypoint), env: { sandbox: bind(SANDBOX_BROKER, entrypoint) } },
    ]));

  it('passes when only the listed Workers bind the broker, under MONDAY_AUTH', () => {
    assert.deepEqual(checkUnlistedBrokerServices({ ...listed(), 'svbc-calendars/wrangler.jsonc': { name: 'x' } }), []);
  });
  it('flags an unlisted Worker binding either broker, in any env, under any name', () => {
    const files = listed();
    files['new-worker/wrangler.jsonc'] = { services: [{ binding: 'MONDAY_SYNC', service: BROKER, entrypoint: 'SyncToken' }] };
    files['other/wrangler.staging.jsonc'] = { env: { staging: { services: [{ binding: 'AUTH', service: SANDBOX_BROKER }] } } };
    assert.deepEqual(checkUnlistedBrokerServices(files), [
      'new-worker/wrangler.jsonc (production): binds svbc-monday-auth (entrypoint "SyncToken") as MONDAY_SYNC but is not in EXPECTED; add it with its entrypoint',
      'other/wrangler.staging.jsonc (staging): binds svbc-monday-auth-sandbox (entrypoint "(default)") as AUTH but is not in EXPECTED; add it with its entrypoint',
    ]);
  });
  it('flags a listed Worker with a second broker binding under another name', () => {
    const files = listed();
    files['monday-backup/wrangler.jsonc'].services.push({ binding: 'MONDAY_SYNC', service: BROKER, entrypoint: 'SyncToken' });
    assert.deepEqual(checkUnlistedBrokerServices(files), [
      'monday-backup/wrangler.jsonc (production): binds svbc-monday-auth (entrypoint "SyncToken") as MONDAY_SYNC; only MONDAY_AUTH may bind the broker',
    ]);
  });
  // checkBindings compares the top level and env.sandbox only, so a MONDAY_AUTH binding under any
  // other env name would otherwise go uncompared.
  it('flags a listed Worker binding the broker as MONDAY_AUTH under an env other than sandbox', () => {
    const files = listed();
    files['monday-backup/wrangler.jsonc'].env.staging = bind(BROKER, 'SyncToken');
    assert.deepEqual(checkUnlistedBrokerServices(files), [
      'monday-backup/wrangler.jsonc (staging): binds svbc-monday-auth (entrypoint "SyncToken") as MONDAY_AUTH; only the top level and env.sandbox may bind the broker',
    ]);
  });
  // checkBindings reads the first MONDAY_AUTH in a scope; a second one would be the one deployed.
  it('flags a second MONDAY_AUTH broker binding in one scope', () => {
    const files = listed();
    files['monday-backup/wrangler.jsonc'].env.sandbox.services.push({ binding: 'MONDAY_AUTH', service: BROKER, entrypoint: 'SyncToken' });
    assert.deepEqual(checkUnlistedBrokerServices(files), [
      'monday-backup/wrangler.jsonc (sandbox): binds the broker as MONDAY_AUTH 2 times; a scope may bind it once',
    ]);
  });
});

describe('EXPECTED', () => {
  it('covers the member-portal writer from its own config file', () => {
    assert.equal(EXPECTED['member-portal-writer'], 'SyncToken');
    assert.equal(configPathFor('member-portal-writer'), 'member-portal/wrangler.writer.jsonc');
    assert.equal(configPathFor('member-portal'), 'member-portal/wrangler.jsonc');
  });
});

it('passes the repo as it is', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  assert.deepEqual(checkBindings(loadConfigs(root)), []);
  const all = loadAllConfigs(root);
  assert.ok('member-portal/wrangler.writer.jsonc' in all && 'svbc-calendars/wrangler.jsonc' in all);
  assert.deepEqual(checkUnlistedBrokerServices(all), []);
});
