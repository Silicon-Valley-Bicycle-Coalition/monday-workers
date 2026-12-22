import { it } from 'node:test';
import assert from 'node:assert/strict';
import { writePage } from './funder-report.mjs';

it('writes a long page in parts, then deletes the old blocks at most 100 at a time', async () => {
  const old = Array.from({ length: 230 }, (_, i) => ({ id: `old${i}`, parent_block_id: null }));
  const calls = [];
  const monday = {
    async request(query, vars) {
      if (query.includes('boards(ids')) return { boards: [{ items_page: { items: [{ id: '1', name: 'SMCTA 2026', column_values: [{ file: { doc: { id: 'd' } } }] }] } }] };
      if (query.includes('docs(ids')) return { docs: [{ blocks: old.slice((vars.page - 1) * 100, vars.page * 100) }] };
      if (query.includes('add_content_to_doc_from_markdown')) {
        calls.push(['add', vars.markdown.split('\n').length]);
        return { add_content_to_doc_from_markdown: { success: true } };
      }
      if (query.includes('delete_doc_blocks')) calls.push(['delete', vars.ids.length]);
      return {};
    },
  };
  const markdown = Array.from({ length: 1000 }, (_, i) => `- line ${i}`).join('\n');
  assert.equal(await writePage(monday, { boardId: 1, doc: 'c' }, 'SMCTA 2026', markdown), '1');
  assert.deepEqual(calls, [['add', 480], ['add', 480], ['add', 40], ['delete', 100], ['delete', 100], ['delete', 30]]);
});
