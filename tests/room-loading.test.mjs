import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRoomContent } from '../js/room-loading.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('admin panel failure does not prevent chat messages from rendering', async () => {
  const messages = [{ id: 'message-1' }];
  const rendered = [];
  const errors = [];

  await loadRoomContent({
    loadMessages: async () => messages,
    loadAdminPanel: async () => { throw new Error('admin data unavailable'); },
    isCurrent: () => true,
    onMessages: rows => rendered.push(...rows),
    onError: error => errors.push(error)
  });

  assert.deepEqual(rendered, messages);
  assert.equal(errors.length, 1);
  assert.match(errors[0].adminPanelError.message, /admin data unavailable/);
  assert.equal(errors[0].messageError, null);
});

test('chat messages render before a slow admin panel finishes', async () => {
  const adminPanel = deferred();
  let rendered = false;
  const loading = loadRoomContent({
    loadMessages: async () => [{ id: 'message-1' }],
    loadAdminPanel: () => adminPanel.promise,
    isCurrent: () => true,
    onMessages: () => { rendered = true; },
    onError: () => {}
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rendered, true);
  adminPanel.resolve();
  await loading;
});

test('stale room loads neither render messages nor show errors', async () => {
  let current = true;
  const errors = [];
  let resolveMessages;
  const loading = loadRoomContent({
    loadMessages: () => new Promise(resolve => { resolveMessages = resolve; }),
    loadAdminPanel: async () => { throw new Error('stale admin failure'); },
    isCurrent: () => current,
    onMessages: () => assert.fail('stale messages must not render'),
    onError: error => errors.push(error)
  });

  await new Promise(resolve => setImmediate(resolve));
  current = false;
  resolveMessages([{ id: 'old-message' }]);
  await loading;
  assert.deepEqual(errors, []);
});

test('chat load errors are reported without failing independently loaded admin data', async () => {
  const errors = [];
  await loadRoomContent({
    loadMessages: async () => { throw new Error('message query failed'); },
    loadAdminPanel: async () => {},
    isCurrent: () => true,
    onMessages: () => assert.fail('messages are unavailable'),
    onError: error => errors.push(error)
  });

  assert.equal(errors.length, 1);
  assert.match(errors[0].messageError.message, /message query failed/);
  assert.equal(errors[0].adminPanelError, null);
});
