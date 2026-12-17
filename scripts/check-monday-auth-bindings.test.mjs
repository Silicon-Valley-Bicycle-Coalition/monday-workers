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
  targetFor,
} from './check-monday-auth-bindings.mjs';
import { loadAllConfigs } from './lib/cloudflare-config.mjs';

const svc = (worker, exportName) => ({ type: 'worker', worker, exportName });
const bind = (service, entrypoint) => ({ worker: { name: 'w', env: { OTHER: svc('x'), MONDAY_AUTH: svc(service, entrypoint) } } });
// { [dir]: { [mode]: config } } with every EXPECTED Worker bound correctly in both of its modes.
const correct = () => {
  const all = {};
  for (const [worker, entrypoint] of Object.entries(EXPECTED)) {
    const { dir, production, sandbox } = targetFor(worker);
    all[dir] = { ...all[dir], [production]: bind(BROKER, entrypoint), [sandbox]: bind(SANDBOX_BROKER, entrypoint) };
  }
  return all;
};
const monday = (config) => config.worker.env.MONDAY_AUTH;

describe('checkBindings', () => {
  it('passes when every Worker binds its entrypoint in both modes', () => {
    assert.deepEqual(checkBindings(correct()), []);
  });
  it('flags a Worker bound to the wrong entrypoint', () => {
    const all = correct();
    monday(all['monday-backup'].production).exportName = 'SyncToken';
    const problems = checkBindings(all);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /monday-backup \(production\).*"SyncToken", expected "ReadOnlyToken"/);
  });
  it('flags a sandbox mode bound to production monday-auth', () => {
    const all = correct();
    monday(all['funraise-sync'].sandbox).worker = BROKER;
    const problems = checkBindings(all);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /funraise-sync \(sandbox\).*"svbc-monday-auth", expected "svbc-monday-auth-sandbox"/);
  });
  it('flags production bound to the sandbox broker', () => {
    const all = correct();
    monday(all['eventbrite-sync'].production).worker = SANDBOX_BROKER;
    assert.match(checkBindings(all)[0], /eventbrite-sync \(production\).*expected "svbc-monday-auth"/);
  });
  it('checks the member-portal writer in its own modes', () => {
    const all = correct();
    monday(all['member-portal']['writer-sandbox']).exportName = 'PortalToken';
    assert.deepEqual(checkBindings(all), ['member-portal-writer (sandbox): MONDAY_AUTH binds entrypoint "PortalToken", expected "SyncToken"']);
    delete all['member-portal'].writer;
    assert.ok(checkBindings(all).includes('member-portal-writer (production): member-portal/cloudflare.config.ts has no mode "writer"'));
  });
  it('flags a Worker with no MONDAY_AUTH binding', () => {
    const all = correct();
    delete all['member-portal'].production.worker.env.MONDAY_AUTH;
    delete all['report-digests'].sandbox.worker.env;
    assert.deepEqual(checkBindings(all), [
      'member-portal (production): no MONDAY_AUTH service binding',
      'report-digests (sandbox): no MONDAY_AUTH service binding',
    ]);
  });
  it('flags a Worker whose config is missing, and an unlisted Worker binding MONDAY_AUTH', () => {
    const all = correct();
    delete all['quickbooks-sync'];
    all['new-worker'] = all['eventbrite-sync'];
    all['svbc-calendars'] = { production: { worker: { name: 'x' } } };
    const problems = checkBindings(all);
    assert.ok(problems.some((p) => p.startsWith('quickbooks-sync: no cloudflare.config.ts')));
    assert.ok(problems.some((p) => p.startsWith('new-worker: binds MONDAY_AUTH but is not in EXPECTED')));
    assert.ok(!problems.some((p) => p.startsWith('svbc-calendars')));
  });
});

describe('checkUnlistedBrokerServices', () => {
  it('passes when only the listed Workers bind the broker, under MONDAY_AUTH', () => {
    assert.deepEqual(checkUnlistedBrokerServices({ ...correct(), 'svbc-calendars': { production: { worker: { name: 'x' } } } }), []);
  });
  it('flags an unlisted Worker binding either broker, in any mode, under any name', () => {
    const all = correct();
    all['new-worker'] = { production: { worker: { name: 'n', env: { MONDAY_SYNC: svc(BROKER, 'SyncToken') } } } };
    all.other = { staging: { worker: { name: 'o', env: { AUTH: svc(SANDBOX_BROKER) } } } };
    assert.deepEqual(checkUnlistedBrokerServices(all), [
      'new-worker/cloudflare.config.ts: binds svbc-monday-auth (entrypoint "SyncToken") as MONDAY_SYNC but is not in EXPECTED; add it with its entrypoint',
      'other/cloudflare.config.ts --mode staging: binds svbc-monday-auth-sandbox (entrypoint "(default)") as AUTH but is not in EXPECTED; add it with its entrypoint',
    ]);
  });
  it('flags a listed Worker with a second broker binding under another name', () => {
    const all = correct();
    all['monday-backup'].production.worker.env.MONDAY_SYNC = svc(BROKER, 'SyncToken');
    assert.deepEqual(checkUnlistedBrokerServices(all), [
      'monday-backup/cloudflare.config.ts: binds svbc-monday-auth (entrypoint "SyncToken") as MONDAY_SYNC; only MONDAY_AUTH may bind the broker',
    ]);
  });
  // checkBindings compares only the modes EXPECTED names, so a MONDAY_AUTH binding in any other
  // mode would otherwise go uncompared.
  it('flags a listed Worker binding the broker as MONDAY_AUTH in a mode EXPECTED does not compare', () => {
    const all = correct();
    all['monday-backup'].staging = bind(BROKER, 'SyncToken');
    all['member-portal'].local = bind(SANDBOX_BROKER, 'PortalToken');
    assert.deepEqual(checkUnlistedBrokerServices(all), [
      'member-portal/cloudflare.config.ts --mode local: binds svbc-monday-auth-sandbox (entrypoint "PortalToken") as MONDAY_AUTH; only the modes in EXPECTED (production, sandbox, writer, writer-sandbox) may bind the broker',
      'monday-backup/cloudflare.config.ts --mode staging: binds svbc-monday-auth (entrypoint "SyncToken") as MONDAY_AUTH; only the modes in EXPECTED (production, sandbox) may bind the broker',
    ]);
  });
});

describe('EXPECTED', () => {
  it('covers the member-portal writer from its own modes', () => {
    assert.equal(EXPECTED['member-portal-writer'], 'SyncToken');
    assert.deepEqual(targetFor('member-portal-writer'), { dir: 'member-portal', production: 'writer', sandbox: 'writer-sandbox' });
    assert.deepEqual(targetFor('member-portal'), { dir: 'member-portal', production: 'production', sandbox: 'sandbox' });
  });
});

it('passes the repo as it is', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const all = await loadAllConfigs(root);
  assert.ok(all['member-portal'].writer && all['svbc-calendars']);
  assert.deepEqual(checkBindings(all), []);
  assert.deepEqual(checkUnlistedBrokerServices(all), []);
});
