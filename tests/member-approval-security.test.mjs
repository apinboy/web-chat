import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const migration = await readFile(
  new URL('../migrations/member-approval-private-groups.sql', import.meta.url),
  'utf8'
);

test('migration preserves existing accounts and gates newly registered members', () => {
  assert.match(migration, /select u\.id, u\.email,[\s\S]*'approved'/i);
  assert.match(migration, /status text not null default 'pending'/i);
  assert.match(migration, /case when new\.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid then 'approved' else 'pending' end/i);
});

test('member state and roles are only mutable through restricted administrator functions', () => {
  assert.match(migration, /revoke all on public\.profiles, public\.rooms, public\.messages,[\s\S]*from anon, authenticated/i);
  assert.match(migration, /create or replace function public\.set_member_status[\s\S]*chat_is_admin\(\)/i);
  assert.match(migration, /create or replace function public\.set_member_role[\s\S]*chat_is_super_admin\(\)/i);
  assert.match(migration, /p_user_id <> '1256920b-010c-4792-b75e-25662ae95355'::uuid/i);
  assert.match(migration, /alter function %s owner to postgres/i);
  assert.match(migration, /revoke all on function %s from public, anon/i);
});

test('private chat data and attachment signed URLs require approved group membership', () => {
  assert.match(migration, /create policy "approved members can read accessible messages"[\s\S]*chat_can_access_room\(room_id\)/i);
  assert.match(migration, /create policy "approved members can send to accessible rooms"[\s\S]*chat_can_access_room\(room_id\)/i);
  assert.match(migration, /create or replace function public\.chat_attachment_is_readable[\s\S]*chat_can_access_room\(room\.id\)/i);
  assert.match(migration, /create policy "authenticated can read own or messaged attachments"[\s\S]*chat_attachment_is_readable\(name\)/i);
  assert.match(migration, /alter publication supabase_realtime add table public\.messages/i);
});

test('private group changes use scoped functions instead of direct membership writes', () => {
  assert.match(migration, /create or replace function public\.create_private_room/);
  assert.match(migration, /create or replace function public\.request_room_join/);
  assert.match(migration, /create or replace function public\.review_room_join_request/);
  assert.match(migration, /create or replace function public\.remove_room_member/);
  assert.match(migration, /create or replace function public\.leave_private_room/);
  assert.match(migration, /create or replace function public\.rename_private_room/);
  assert.match(migration, /create or replace function public\.delete_private_room/);
  assert.match(migration, /create or replace function public\.set_room_member_role/);
  assert.doesNotMatch(migration, /grant (?:insert|update|delete) on public\.room_members/i);
  assert.doesNotMatch(migration, /grant (?:insert|update|delete) on public\.room_join_requests/i);
});

test('attachment Edge Function validates membership before using the service role', async () => {
  const source = await readFile(
    new URL('../supabase/functions/upload-chat-attachment/index.ts', import.meta.url),
    'utf8'
  );
  assert.match(source, /from\('profiles'\)[\s\S]*select\('status'\)/i);
  assert.match(source, /profile\?\.status !== 'approved'/);
  assert.match(source, /if \(room\.is_private\)[\s\S]*from\('room_members'\)/);
  assert.match(source, /if \(!membership\) return respond\(403/);
});

test('client gates chat access and exposes member and private-group controls', async () => {
  const app = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(app, /profile\.status !== 'approved'/);
  assert.match(app, /room\.is_private && !roomMembership/);
  assert.match(html, /id="member-admin"/);
  assert.match(html, /id="private-room"/);
  assert.match(html, /id="join-request"/);
  assert.match(html, /id="delete-room"/);
});
