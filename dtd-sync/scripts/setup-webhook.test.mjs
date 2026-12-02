import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existingFor, webhookUrl, ROUTE, EVENT } from './setup-webhook.mjs';

test('webhookUrl joins the Worker URL and the route, with or without a trailing slash', () => {
  assert.equal(webhookUrl('https://w.example.workers.dev'), `https://w.example.workers.dev${ROUTE}`);
  assert.equal(webhookUrl('https://w.example.workers.dev/'), `https://w.example.workers.dev${ROUTE}`);
});

test('existingFor finds only a column-change webhook on that exact column', () => {
  const hooks = [
    { id: '1', event: EVENT, config: '{"columnId":"file_a"}' },
    { id: '2', event: EVENT, config: '{"columnId":"file_b"}' },
    { id: '3', event: 'create_item', config: null },
  ];
  assert.deepEqual(existingFor(hooks, 'file_a').map((w) => w.id), ['1']);
  assert.deepEqual(existingFor(hooks, 'file_c'), []);
});
