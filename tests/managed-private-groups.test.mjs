import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const sql = await readFile(new URL('../migrations/managed_private_groups.sql', import.meta.url), 'utf8');
const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const app = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
const chat = await readFile(new URL('../js/chat.js', import.meta.url), 'utf8');
const uploadFunction = await readFile(
  new URL('../supabase/functions/upload-chat-attachment/index.ts', import.meta.url), 'utf8'
);
const deletionFunction = await readFile(
  new URL('../supabase/functions/permanently-delete-group/index.ts', import.meta.url), 'utf8'
);

test('migration preserves existing public rooms and requires approval for new members', () => {
  assert.match(sql, /add column if not exists room_type text not null default 'public'/);
  assert.match(sql, /insert into public\.member_profiles[\s\S]*from auth\.users/);
  assert.match(sql, /then 'approved' else 'pending' end/);
  assert.match(sql, /1256920b-010c-4792-b75e-25662ae95355/);
  assert.match(sql, /lower\(coalesce\(new\.email, ''\)\) = 'apinboy@gmail\.com'/);
  assert.match(sql, /insert into public\.member_audit_logs[\s\S]*trim\(decision_reason\)/);
  assert.match(sql, /create policy "super admins can view member audit logs"/);
  assert.match(sql, /create policy "approved users can view accessible rooms"/);
  assert.match(sql, /public\.chat_can_write_room\(room_id\)/);
  assert.match(sql, /public\.chat_is_approved\(\)/);
});

test('private-group workflows are protected by role-checked database functions', () => {
  assert.match(sql, /request_private_group/);
  assert.match(sql, /request_group_membership/);
  assert.match(sql, /at least one approved group admin/i);
  assert.match(sql, /Every group admin must be an approved member/);
  assert.match(sql, /public\.chat_is_super_admin\(\)/);
  assert.match(sql, /public\.chat_is_room_admin\(request_row\.room_id\)/);
  assert.match(sql, /Locked or deleted groups cannot change membership/);
  assert.match(sql, /create policy "users can view accessible room messages"/);
  assert.match(sql, /create policy "authenticated can read permitted group attachments"/);
});

test('lock, soft delete, legal hold, and restore actions preserve data and audit reasons', () => {
  assert.match(sql, /locked_at timestamptz/);
  assert.match(sql, /deleted_at timestamptz/);
  assert.match(sql, /legal_hold boolean not null default false/);
  assert.match(sql, /superadmin_set_group_state/);
  assert.match(sql, /superadmin_set_legal_hold/);
  assert.match(sql, /prevent_group_data_delete_on_hold/);
  assert.match(sql, /Messages under legal hold cannot be deleted/);
  assert.match(sql, /chat_can_delete_unreferenced_attachment/);
  assert.match(sql, /'legal_hold_enabled'/);
  assert.match(sql, /'legal_hold_released'/);
  assert.match(sql, /'soft_deleted'/);
  assert.match(sql, /'restored'/);
});

test('permanent deletion is service-role-only, hold-checked, and cleans Storage before rows', () => {
  assert.match(sql, /auth\.role\(\) <> 'service_role'/);
  assert.match(sql, /Groups under legal hold cannot be permanently deleted/);
  assert.match(sql, /group_permanent_delete_jobs/);
  assert.match(sql, /'permanently_deleted'/);
  assert.match(sql, /'permanent_delete_started', trim\(deletion_reason\)/);
  assert.match(sql, /room_state <> 'purging'/);
  assert.match(sql, /job_status <> 'pending'/);
  assert.match(sql, /job_actor <> actor/);
  assert.match(sql, /Cannot complete after cleanup failure/);
  assert.match(sql, /lower\(u\.email\) = 'apinboy@gmail\.com'/);
  assert.match(deletionFunction, /authData\.user\.id !== SUPER_ADMIN_ID/);
  assert.match(deletionFunction, /input\.reason\.trim\(\)/);
  assert.match(deletionFunction, /storage\.from\(BUCKET\)\.remove/);
  assert.match(deletionFunction, /complete_group_permanent_delete/);
  assert.match(deletionFunction, /fail_group_permanent_delete/);
  assert.match(app, /window\.confirm\(`確定永久刪除/);
  assert.match(app, /window\.confirm\('再次確認/);
});

test('room read permission requires an existing room and active membership for non-admin users', () => {
  const helper = sql.match(/create or replace function public\.chat_can_read_room[\s\S]*?\n\$\$;/)?.[0] || '';
  assert.match(helper, /exists\s*\(\s*select 1 from public\.rooms r\s*where r\.id = target_room/);
  assert.match(helper, /public\.chat_is_super_admin\(\)/);
  assert.match(helper, /r\.status = 'active'/);
  assert.match(helper, /r\.room_type = 'public'/);
  assert.match(helper, /m\.room_id = r\.id and m\.user_id = auth\.uid\(\)/);
});

test('permanent cleanup discovers Storage and database attachments, retries, and verifies empty Storage', () => {
  assert.match(deletionFunction, /listGroupObjects/);
  assert.match(deletionFunction, /listDatabaseAttachmentPaths/);
  assert.match(deletionFunction, /\[\.\.\.new Set\(\[\.\.\.storagePaths, \.\.\.databasePaths\]\)\]/);
  assert.doesNotMatch(deletionFunction, /paths:\s*input\.(paths|object_paths)/);
  assert.match(deletionFunction, /for \(let index = 0; index < objectPaths\.length; index \+= 100\)/);
  assert.match(deletionFunction, /const remaining = await listGroupObjects/);
  assert.match(deletionFunction, /if \(!remaining\.length\) break/);
  assert.match(deletionFunction, /finalRemaining/);
  assert.match(deletionFunction, /for \(let attempt = 0; attempt < 5; attempt\+\+\)/);
  assert.match(deletionFunction, /fail_group_permanent_delete/);
  assert.match(deletionFunction, /actor: authData\.user\.id/);
  assert.match(deletionFunction, /assertDeletionAllowed/);
});

test('cleanup failure and missing or retained attachments cannot complete the deletion', () => {
  assert.match(deletionFunction, /附件清理失敗/);
  assert.match(deletionFunction, /Storage 清空驗證失敗/);
  assert.match(deletionFunction, /仍有 \$\{remaining\.length\} 個附件未能清理/);
  assert.match(deletionFunction, /清理期間偵測到資料保留/);
  assert.match(sql, /status text not null default 'pending'/);
  assert.match(sql, /job_status <> 'pending'/);
  assert.match(sql, /update public\.group_permanent_delete_jobs set status = 'failed'/);
});

test('legal hold blocks permanent deletion and makes Storage deletion checks hold-aware', () => {
  assert.match(sql, /held then raise exception 'Groups under legal hold cannot be permanently deleted\.'/);
  assert.match(sql, /superadmin_set_legal_hold[\s\S]*current_state = 'purging'/);
  assert.match(sql, /chat_can_delete_unreferenced_attachment/);
  assert.match(sql, /r\.legal_hold/);
  assert.match(deletionFunction, /data\.legal_hold/);
  assert.match(deletionFunction, /清理期間偵測到資料保留/);
  assert.match(sql, /prevent_group_data_delete_on_hold/);
});

test('upload Edge Function blocks attachments for inactive groups and schema includes migration', () => {
  assert.match(uploadFunction, /room\.status !== 'active'/);
  assert.match(uploadFunction, /rpc\('chat_can_write_room'/);
  assert.match(app, /getMessages\(room\.id, profile\.is_super_admin\)/);
  assert.match(chat, /\.range\(offset, offset \+ pageSize - 1\)/);
  assert.ok(schema.endsWith(sql));
});
