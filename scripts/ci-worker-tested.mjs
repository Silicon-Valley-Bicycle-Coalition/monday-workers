#!/usr/bin/env node
// Answers whether this run's own `test (<dir>)` job passed, so a deploy entry can go ahead for its
// Worker even when another Worker's test failed in the same run. Before this, one failing test
// skipped every deploy in the run, and the skip-when-superseded rule (ci-superseded.mjs) had
// already sent older runs' deploys to that run, so Workers whose own tests passed stayed out of
// date until each one changed again (Dependabot's #349, 2026-12-14: one sync-watchdog test held
// eleven production Workers past their deploys).
//
//   node scripts/ci-worker-tested.mjs --dir <worker>
//
// Reads the run's latest job attempts from the GitHub API (GITHUB_REPOSITORY, GITHUB_RUN_ID and
// GH_TOKEN or GITHUB_TOKEN; the job needs `actions: read`). Writes `tested=true|false` to
// $GITHUB_OUTPUT (stdout when unset). Exits 1 if it can't read the jobs: answering "not tested"
// then would quietly skip a deploy, and answering "tested" would deploy untested code.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { optionValue } from './ci-changed-workers.mjs';

// jobs: [{ name, conclusion }] from the run's latest attempt. True only when the Worker has at
// least one test job and every one of them succeeded.
export function workerTested(jobs, dir) {
  if (!dir) throw new Error('--dir is required');
  const own = jobs.filter((j) => j.name === `test (${dir})`);
  return own.length > 0 && own.every((j) => j.conclusion === 'success');
}

export async function runJobs({ repo, runId, token, fetchImpl = fetch }) {
  if (!repo || !runId || !token) throw new Error('GITHUB_REPOSITORY, GITHUB_RUN_ID and a token are required');
  const jobs = [];
  for (let page = 1; ; page++) {
    const res = await fetchImpl(
      `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`,
      { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } },
    );
    if (!res.ok) throw new Error(`GitHub API: listing the run's jobs returned ${res.status}`);
    const body = await res.json();
    jobs.push(...body.jobs.map((j) => ({ name: j.name, conclusion: j.conclusion })));
    if (body.jobs.length < 100 || jobs.length >= body.total_count) return jobs;
  }
}

async function run(argv) {
  const dir = optionValue(argv, '--dir', '');
  const jobs = await runJobs({
    repo: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID,
    token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
  });
  const out = `tested=${workerTested(jobs, dir)}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out);
  else process.stdout.write(out);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exit(1); });
}
