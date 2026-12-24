import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(
  new URL('../migrations/phase4_identity_and_names.sql', import.meta.url),
  'utf8'
);

test('fixed administrator identity is configured', () => {
  assert.match(sql, /2522b297-a8ef-4623-959d-4866b3ac03ff/);
  assert.match(sql, /linjashi53@gmail\.com/);
  assert.match(sql, /管理員/);
});

test('display names have a unique normalized index', () => {
  assert.match(
    sql,
    /create unique index member_profiles_display_name_unique_idx/
  );
  assert.match(sql, /lower\(btrim\(display_name\)\)/);
});

test('registration requires a valid display name', () => {
  assert.match(sql, /char_length\(initial_name\) not between 1 and 50/);
  assert.match(sql, /initial_name like '%管理員%'/);
});

test('existing profiles preserve display names', () => {
  assert.match(sql, /-- Existing members: preserve display name and approval status/);
  assert.match(sql, /set email = coalesce\(new\.email, ''\)/);
});

test('members can update their own display name through RPC', () => {
  assert.match(sql, /function public\.update_my_display_name\(new_name text\)/);
  assert.match(sql, /where user_id = auth\.uid\(\)/);
});

test('fixed administrator cannot change their name', () => {
  assert.match(sql, /The fixed administrator cannot change their display name/);
});

test('super administrator column remains available during migration', () => {
  assert.match(sql, /is_super_admin/);
});

test('fixed administrator email is checked before existing profile handling', () => {
  const functionBody = sql.split(
    'create or replace function public.chat_sync_member_profile()'
  )[1].split('-- 7. Allow members')[0];

  const emailCheck = functionBody.indexOf(
    "lower(coalesce(new.email, '')) <> 'linjashi53@gmail.com'"
  );
  const existingCheck = functionBody.indexOf(
    '-- Existing members: preserve display name and approval status'
  );

  assert.ok(emailCheck >= 0);
  assert.ok(existingCheck > emailCheck);
});

test('member UUID cannot be changed', () => {
  assert.match(
    sql,
    /new\.user_id is distinct from old\.user_id/
  );
});

test('reserved administrator name is checked before assignment', () => {
  const checkPosition = sql.indexOf(
    '-- 3. Verify the reserved name is available.'
  );
  const updatePosition = sql.indexOf(
    '-- 3. Set the fixed administrator name.'
  );

  assert.ok(checkPosition >= 0);
  assert.ok(updatePosition > checkPosition);
});
