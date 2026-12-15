import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runJobs, workerTested } from './ci-worker-tested.mjs';

const job = (name, conclusion) => ({ name, conclusion });

describe('workerTested', () => {
  it("is true when the Worker's own test passed, even if another Worker's failed", () => {
    const jobs = [job('changes', 'success'), job('test (alpha)', 'success'), job('test (beta)', 'failure')];
    assert.equal(workerTested(jobs, 'alpha'), true);
    assert.equal(workerTested(jobs, 'beta'), false);
  });
  it('is false when the test was cancelled or skipped', () => {
    assert.equal(workerTested([job('test (alpha)', 'cancelled')], 'alpha'), false);
    assert.equal(workerTested([job('test (alpha)', 'skipped')], 'alpha'), false);
  });
  it('is false when the Worker has no test job in the run', () => {
    assert.equal(workerTested([job('test (beta)', 'success')], 'alpha'), false);
  });
  it('matches the whole name, so one Worker never borrows a longer-named one', () => {
    assert.equal(workerTested([job('test (member-portal-writer)', 'success')], 'member-portal'), false);
  });
  it('refuses a missing --dir', () => {
    assert.throws(() => workerTested([], ''), /--dir/);
  });
});

describe('runJobs', () => {
  const page = (jobs, total) => ({ ok: true, json: async () => ({ total_count: total, jobs }) });
  it('reads every page of the latest attempt', async () => {
    const first = Array.from({ length: 100 }, (_, i) => job(`j${i}`, 'success'));
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      return urls.length === 1 ? page(first, 101) : page([job('test (alpha)', 'success')], 101);
    };
    const jobs = await runJobs({ repo: 'o/r', runId: '7', token: 't', fetchImpl });
    assert.equal(jobs.length, 101);
    assert.match(urls[0], /runs\/7\/jobs\?filter=latest&per_page=100&page=1$/);
    assert.match(urls[1], /page=2$/);
  });
  it('fails rather than guess when the API refuses', async () => {
    const fetchImpl = async () => ({ ok: false, status: 403 });
    await assert.rejects(runJobs({ repo: 'o/r', runId: '7', token: 't', fetchImpl }), /403/);
  });
  it('needs the run and a token', async () => {
    await assert.rejects(runJobs({ repo: 'o/r', runId: '', token: 't' }), /required/);
  });
});
