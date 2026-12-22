import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writePage } from './funder-report.mjs';

// A doc as Monday keeps it: top-level blocks in page order. With no afterBlockId, a part goes at the end as it
// was `lag` parts ago, as seen on 2026-12-22. `slow` reads pass before a part shows.
function fakeDoc({ old = 0, lag = 1, slow = 0, misplace = false } = {}) {
  let blocks = Array.from({ length: old }, (_, i) => `old${i}`);
  const ends = [blocks.length];
  const calls = [];
  let shown = [...blocks];
  let wait = 0;
  let next = 0;
  const monday = {
    async request(query, vars) {
      if (query.includes('boards(ids')) return { boards: [{ items_page: { items: [{ id: '1', name: 'SMCTA 2026', column_values: [{ file: { doc: { id: 'd' } } }] }] } }] };
      if (query.includes('docs(ids')) {
        if (vars.page === 1 && (wait === 0 || --wait === 0)) shown = [...blocks];
        return { docs: [{ blocks: shown.slice((vars.page - 1) * 100, vars.page * 100).map((id) => ({ id, parent_block_id: null })) }] };
      }
      if (query.includes('add_content_to_doc_from_markdown')) {
        const ids = vars.markdown.split('\n').map((line) => `${next++} ${line}`);
        const at = vars.after !== undefined && !misplace ? blocks.indexOf(vars.after) + 1 : ends.at(-1 - lag) ?? ends[0];
        blocks.splice(at, 0, ...ids);
        ends.push(blocks.length);
        wait = slow;
        calls.push(['add', ids.length]);
        return { add_content_to_doc_from_markdown: { success: true, block_ids: ids } };
      }
      if (query.includes('delete_doc_blocks')) {
        calls.push(['delete', vars.ids.length]);
        blocks = blocks.filter((id) => !vars.ids.includes(id));
      }
      return {};
    },
  };
  return { monday, calls, text: () => blocks.map((id) => id.replace(/^\d+ /, '')) };
}

const lines = Array.from({ length: 1000 }, (_, i) => `- line ${i}`);
const write = (doc, text = lines) => writePage(doc.monday, { boardId: 1, doc: 'c' }, 'SMCTA 2026', text.join('\n'), async () => {});

describe('writePage', () => {
  it('writes a long page in parts, in order, then deletes the old blocks at most 100 at a time', async () => {
    const doc = fakeDoc({ old: 230 });
    assert.equal(await write(doc), '1');
    assert.deepEqual(doc.calls, [['add', 480], ['add', 480], ['add', 40], ['delete', 100], ['delete', 100], ['delete', 30]]);
    assert.deepEqual(doc.text(), lines);
  });

  it('replaces a mixed page, whose old blocks can swap places between reads', async () => {
    const doc = fakeDoc({ old: 6 });
    let reads = 0;
    doc.monday.request = ((request) => async (query, vars) => {
      const answer = await request(query, vars);
      if (query.includes('docs(ids') && vars.page === 1 && reads++ % 2 === 1) answer.docs[0].blocks.splice(0, 2, ...answer.docs[0].blocks.slice(0, 2).reverse());
      return answer;
    })(doc.monday.request);
    await write(doc);
    assert.deepEqual(doc.text(), lines);
  });

  it('waits for a part to show before it writes the next', async () => {
    const doc = fakeDoc({ slow: 4 });
    await write(doc);
    assert.deepEqual(doc.text(), lines);
  });

  it('stops, and keeps the old content, when a part never shows or is in the wrong place', async () => {
    const never = fakeDoc({ old: 5, slow: 99 });
    await assert.rejects(write(never), /doesn't show what was just added/);
    const mixed = fakeDoc({ old: 5, lag: 0, misplace: true });
    mixed.monday.request = ((request) => async (query, vars) => {
      const answer = await request(query, vars);
      if (query.includes('docs(ids') && mixed.calls.length === 2 && vars.page === 1) answer.docs[0].blocks.reverse();
      return answer;
    })(mixed.monday.request);
    await assert.rejects(write(mixed), /in the wrong place/);
    for (const doc of [never, mixed]) assert.ok(!doc.calls.some(([kind]) => kind === 'delete'));
  });

  it('writes a short page in one call, with no read after it', async () => {
    const doc = fakeDoc({ old: 3 });
    await write(doc, ['# Title', '- one']);
    assert.deepEqual(doc.calls, [['add', 2], ['delete', 3]]);
    assert.deepEqual(doc.text(), ['# Title', '- one']);
  });
});
