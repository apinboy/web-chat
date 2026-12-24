import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(
  new URL('../js/app.js', import.meta.url),
  'utf8'
);

const auth = readFileSync(
  new URL('../js/auth.js', import.meta.url),
  'utf8'
);

const html = readFileSync(
  new URL('../index.html', import.meta.url),
  'utf8'
);

test('password change dialog exists', () => {
  assert.match(html, /id="password-dialog"/);
  assert.match(html, /id="password-form"/);
});

test('password fields use password input type', () => {
  assert.match(html, /id="new-password"[\s\S]*?type="password"/);
  assert.match(html, /id="confirm-password"[\s\S]*?type="password"/);
});

test('password update uses Supabase Auth', () => {
  assert.match(auth, /db\.auth\.updateUser\(\{\s*password\s*\}\)/);
});

test('password confirmation is validated', () => {
  assert.match(app, /password !== confirmPassword/);
});

test('password minimum length is validated', () => {
  assert.match(app, /password\.length < 8/);
});

test('password error appears inside dialog', () => {
  assert.match(html, /id="password-error"/);
  assert.match(app, /passwordError\(/);
});

test('old password reuse error is localized', () => {
  assert.match(app, /新密碼不可與目前密碼相同/);
});

test('password fields are cleared when dialog closes', () => {
  assert.match(app, /el\('password-form'\)\.reset\(\)/);
});
