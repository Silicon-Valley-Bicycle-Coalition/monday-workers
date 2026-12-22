#!/usr/bin/env node
// Lists, then loads, past VTA and SMCTA classes that ran before the attendee webhook existed, so
// the funder reports can count them. Lists only unless --apply.
//
// Like backfill-attendees.mjs, which does one event, nothing here writes to D1 or Monday: each
// delivery is a pointer that the deployed Worker fetches and writes itself, and adopt-before-create
// makes a re-run safe. A registrant who checked in and isn't on the People board becomes a contact
// there, as for any class. Never uses the order route: see "never backfill an event that sold
// tickets before 2026" in the README.
//
// Usage (from eventbrite-sync/, the secrets from the operator keychain):
//   node ../scripts/keychain-env.mjs run --env production -- node scripts/backfill-classes.mjs \
//     [--from 2023-01-01]    first class date, Pacific
//     [--to 2025-10-22]      last class date; Monday already has the classes after it
//     [--funder VTA|SMC]     one funder only
//     [--also <id,id>]       events to load that have no funder in the name
//     [--skip <id,id>]       events to leave out
//     [--max 500]            deliveries in one run; the run says which --from comes next
//     [--apply --worker-url https://eventbrite.workers.bikesiliconvalley.org]   load the listed classes
//     [--pause-ms 5000]      wait between deliveries
//     [--env sandbox]        config/sandbox.json's API base; the Worker URL must be a sandbox Worker
//
// EVENTBRITE_PRIVATE_TOKEN reads the lists. EVENTBRITE_WEBHOOK_SECRET is needed with --apply only,
// and goes in a header, never the URL. Prints class names, ids and counts, and nothing about a person.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTarget, listAttendeesUrl, planAttendeeBackfill, readArg, sendDelivery } from './backfill-orders-lib.mjs';
import {
  checkFlags, FUNDERS, listEventsUrl, parseAttendeeMarks, parseCount, parseDay, parseEventsPage, parseIds, parseOrganizationIds, pickClasses, planRun,
} from './backfill-classes-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// Stop after this many refused deliveries in a row: a wrong secret or a Worker that is down.
const MAX_CONSECUTIVE_FAILURES = 3;
const TIMEOUT_MS = 30_000;

const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readOptions(argv, env) {
  checkFlags(argv);
  const arg = (name, dflt) => readArg(argv, name, dflt);
  const options = {
    from: parseDay(arg('--from', '2023-01-01'), '--from'),
    to: parseDay(arg('--to', '2025-10-22'), '--to'),
    funder: arg('--funder', null),
    also: parseIds(arg('--also', null), '--also'),
    skip: parseIds(arg('--skip', null), '--skip'),
    max: parseCount(arg('--max', '500'), '--max', 1),
    pauseMs: parseCount(arg('--pause-ms', '5000'), '--pause-ms', 0),
    workerUrl: arg('--worker-url', null),
    targetEnv: arg('--env', null),
    apply: argv.includes('--apply'),
    token: env.EVENTBRITE_PRIVATE_TOKEN,
    secret: env.EVENTBRITE_WEBHOOK_SECRET,
  };
  if (options.from > options.to) throw new Error(`--from ${options.from} is after --to ${options.to}`);
  if (options.funder !== null && !FUNDERS.includes(options.funder)) throw new Error(`--funder must be ${FUNDERS.join(' or ')}`);
  if (options.targetEnv !== null && !['sandbox', 'production'].includes(options.targetEnv)) throw new Error('--env must be sandbox or production');
  if (!options.token) throw new Error('EVENTBRITE_PRIVATE_TOKEN is required');
  if (options.apply && (!options.secret || !options.workerUrl)) throw new Error('--apply needs EVENTBRITE_WEBHOOK_SECRET and --worker-url');
  checkTarget(options.targetEnv, options.workerUrl);
  return options;
}

async function getJson(url, token, what) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) return res.json();
    if ((res.status !== 429 && res.status < 500) || attempt === 3) throw new Error(`${what} failed with HTTP ${res.status}`);
    await sleep(2000 * attempt);
  }
}

async function readPages(urlFor, parse, token, what) {
  const pages = [];
  let continuation = null;
  do {
    const page = parse(await getJson(urlFor(continuation), token, what));
    pages.push(page);
    if (page.continuation !== null && page.continuation === continuation) throw new Error(`${what} returned the same page twice`);
    continuation = page.continuation;
  } while (continuation !== null);
  return pages;
}

async function main() {
  const o = readOptions(process.argv.slice(2), process.env);
  const configFile = o.targetEnv === 'sandbox' ? 'sandbox.json' : 'svbc.json';
  const { apiUrl } = JSON.parse(readFileSync(join(HERE, '..', 'config', configFile), 'utf8')).eventbrite;

  const organizations = parseOrganizationIds(await getJson(`${apiUrl}/users/me/organizations/`, o.token, 'listing organizations'));
  if (organizations.length === 0) throw new Error('the token belongs to no Eventbrite organization');
  const events = [];
  for (const id of organizations) {
    const pages = await readPages((continuation) => listEventsUrl(apiUrl, id, { continuation }), parseEventsPage, o.token, `listing events of organization ${id}`);
    events.push(...pages.flatMap((p) => p.events));
  }
  const starts = events.map((e) => e.startsAt).filter((s) => typeof s === 'string').sort();
  log(`Eventbrite returned ${events.length} event(s)${starts.length > 0 ? `, the oldest from ${starts[0].slice(0, 10)}` : ''}.`);

  const { classes, others, outside } = pickClasses(events, o);
  if (outside.length > 0) log(`Left out, not between ${o.from} and ${o.to}: --also ${outside.join(',')}`);
  for (const c of classes) {
    const pages = await readPages((continuation) => listAttendeesUrl(apiUrl, c.id, { continuation }), parseAttendeeMarks, o.token, `listing attendees of event ${c.id}`);
    c.attendees = pages.flatMap((p) => p.attendees);
  }

  const people = (list) => list.reduce((n, c) => n + c.attendees.length, 0);
  const checkedIn = (list) => list.reduce((n, c) => n + c.attendees.filter((a) => a.checkedIn).length, 0);
  log(`\nClasses from ${o.from} to ${o.to}: ${classes.length}`);
  log('date        funder  registrations  checked in  event id  name');
  for (const c of classes) {
    log(`${c.date}  ${c.funder.padEnd(6)}  ${String(c.attendees.length).padStart(13)}  ${String(checkedIn([c])).padStart(10)}  ${c.id}  ${c.name}`);
  }
  for (const funder of [...FUNDERS, '?']) {
    const list = classes.filter((c) => c.funder === funder);
    if (list.length > 0) log(`${funder}: ${list.length} class(es), ${people(list)} registrations, ${checkedIn(list)} checked in`);
  }
  if (others.length > 0) {
    log(`\nAlso ran, with no VTA or SMC in the name: ${others.length}. Not loaded. Add one with --also <event id>.`);
    for (const e of others) log(`${e.date}  ${e.id}  ${e.name}`);
  }
  if (classes.length === 0) return 0;

  const { run, deliveries, nextFrom } = planRun(classes, o.max);
  log(`\nThis run: ${run.length} class(es), ${deliveries} deliveries, about ${Math.ceil((deliveries * o.pauseMs) / 60_000)} minute(s).`);
  log(`Up to ${checkedIn(run)} check-in(s) become People contacts, for those not already there.`);
  const next = nextFrom === null ? null : `The other ${classes.length - run.length} class(es) are over --max ${o.max}. For the next run, use --from ${nextFrom} and the same other options.`;
  if (next !== null) log(next);
  if (!o.apply) {
    log('Nothing loaded. To load this run, add --apply and --worker-url.');
    return 0;
  }

  const url = `${o.workerUrl.replace(/\/$/, '')}/webhooks/eventbrite/attendee`;
  let failed = 0;
  let inARow = 0;
  for (const c of run) {
    const plan = planAttendeeBackfill(c.attendees, { apiUrl, eventId: c.id });
    let sent = 0;
    for (const d of plan.deliveries) {
      const res = await sendDelivery(fetch, url, o.secret, d.delivery);
      if (res.ok) {
        sent++;
        inARow = 0;
      } else {
        failed++;
        log(`NOT sent, ${d.label} of ${c.date} ${c.id}: HTTP ${res.status} ${res.body.slice(0, 200)}`);
        if (++inARow >= MAX_CONSECUTIVE_FAILURES) {
          log(`Stopped after ${inARow} failures in a row. Fix the cause, then run again with --from ${c.date}: what already went makes no second item.`);
          return 1;
        }
      }
      await sleep(o.pauseMs);
    }
    failed += plan.skipped.length;
    log(`${new Date().toISOString()} ${c.date} ${c.id}: ${sent} of ${plan.deliveries.length} sent${plan.skipped.length > 0 ? `, ${plan.skipped.length} with no usable id` : ''}`);
  }
  log(`\nDone: ${run.length} class(es), ${failed} failure(s). The Worker writes them to Monday after this, one at a time.`);
  if (next !== null) log(next);
  return failed > 0 ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(`backfill-classes: ${err instanceof Error ? err.message : 'failed'}`);
  process.exitCode = 1;
}
