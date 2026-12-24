import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(
  new URL('../js/app.js', import.meta.url),
  'utf8'
);

const rooms = readFileSync(
  new URL('../js/rooms.js', import.meta.url),
  'utf8'
);

const html = readFileSync(
  new URL('../index.html', import.meta.url),
  'utf8'
);

test('account avatar and menu exist', () => {
  assert.match(html, /id="account-avatar"/);
  assert.match(html, /id="account-menu"/);
});

test('display name dialog exists', () => {
  assert.match(html, /id="display-name-dialog"/);
  assert.match(html, /id="display-name-form"/);
});

test('display name RPC is connected', () => {
  assert.match(rooms, /rpc\('update_my_display_name'/);
  assert.match(app, /updateMyDisplayName\(name\)/);
});

test('fixed administrator cannot edit display name', () => {
  assert.match(app, /user\.id !== FIXED_ADMIN_ID/);
});

test('display name validation rejects reserved title', () => {
  assert.match(app, /name\.includes\('管理員'\)/);
});

test('successful update refreshes account identity', () => {
  assert.match(app, /profile\.display_name = savedName/);
  assert.match(app, /updateAccountIdentity\(\)/);
});

test('duplicate name error is handled', () => {
  assert.match(app, /error\.code === '23505'/);
});
