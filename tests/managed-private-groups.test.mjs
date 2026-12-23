import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { isCurrentSuperAdmin, SUPER_ADMIN_EMAIL, SUPER_ADMIN_ID } from '../supabase/functions/permanently-delete-group/authorization.mjs';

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
const workflow = await readFile(
  new URL('../supabase/functions/permanently-delete-group/workflow.mjs', import.meta.url), 'utf8'
);
const storageListing = await readFile(
  new URL('../supabase/functions/permanently-delete-group/storage-listing.mjs', import.meta.url), 'utf8'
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
  assert.match(sql, /chat_lock_active_room_for_message/);
  assert.match(sql, /before insert on public\.messages/);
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
  assert.match(sql, /job_status <> 'cleaned'/);
  assert.match(sql, /job_actor <> actor/);
  assert.match(sql, /Storage cleanup has not been confirmed/);
  assert.match(sql, /lower\(u\.email\) = 'apinboy@gmail\.com'/);
  assert.match(deletionFunction, /userClient\.rpc\('chat_is_super_admin'\)/);
  assert.match(deletionFunction, /isCurrentSuperAdmin\(authData\.user, profile, helperResult\)/);
  assert.match(deletionFunction, /input\.reason\.trim\(\)/);
  assert.match(workflow, /complete_group_permanent_delete/);
  assert.match(deletionFunction, /fail_group_permanent_delete/);
  assert.match(deletionFunction, /console\.error\(JSON\.stringify/);
  assert.match(deletionFunction, /Permanent deletion failed\. Please retry or contact an administrator\./);
  assert.doesNotMatch(deletionFunction, /return respond\(500, \{ error: `\$\{message\}/);
  assert.match(workflow, /begin_group_permanent_delete/);
  assert.match(workflow, /mark_group_permanent_delete_cleaned/);
  assert.match(workflow, /complete_group_permanent_delete/);
  assert.match(storageListing, /storage\.from\('chat-attachments'\)\.remove/);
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
  assert.match(deletionFunction, /listDatabaseAttachmentPaths/);
  assert.match(workflow, /\[\.\.\.new Set\(\[\.\.\.storagePaths, \.\.\.databasePaths\]\)\]/);
  assert.doesNotMatch(deletionFunction, /paths:\s*input\.(paths|object_paths)/);
  assert.match(deletionFunction, /fail_group_permanent_delete/);
  assert.match(deletionFunction, /actor: authData\.user\.id/);
  assert.match(deletionFunction, /assertDeletionAllowed/);
  assert.match(workflow, /await listGroupObjects\(admin\.storage, roomId\)/);
  assert.match(workflow, /if \(remaining\.length\)/);
});

test('permanent deletion rejects a suspended or non-super-admin account', () => {
  const user = { id: SUPER_ADMIN_ID, email: SUPER_ADMIN_EMAIL };
  assert.equal(isCurrentSuperAdmin(user, {
    user_id: SUPER_ADMIN_ID,
    status: 'approved',
    is_super_admin: true
  }, true), true);
  assert.equal(isCurrentSuperAdmin(user, {
    user_id: SUPER_ADMIN_ID,
    status: 'suspended',
    is_super_admin: true
  }, true), false);
  assert.equal(isCurrentSuperAdmin(user, {
    user_id: SUPER_ADMIN_ID,
    status: 'approved',
    is_super_admin: false
  }, true), false);
  assert.equal(isCurrentSuperAdmin(user, {
    user_id: SUPER_ADMIN_ID,
    status: 'approved',
    is_super_admin: true
  }, false), false);
});

test('cleanup failure and missing or retained attachments cannot complete the deletion', () => {
  assert.match(workflow, /Storage verification found/);
  assert.match(sql, /status in \('pending', 'failed', 'cleaned'\)/);
  assert.match(sql, /job_status <> 'cleaned'/);
  assert.match(sql, /update public\.group_permanent_delete_jobs set status = 'failed'/);
});

test('legal hold blocks permanent deletion and makes Storage deletion checks hold-aware', () => {
  assert.match(sql, /held then raise exception 'Groups under legal hold cannot be permanently deleted\.'/);
  assert.match(sql, /superadmin_set_legal_hold[\s\S]*current_state = 'purging'/);
  assert.match(sql, /chat_can_delete_unreferenced_attachment/);
  assert.match(sql, /r\.legal_hold/);
  assert.match(deletionFunction, /data\.legal_hold/);
  assert.match(deletionFunction, /legal_hold/);
  assert.match(sql, /prevent_group_data_delete_on_hold/);
});

test('permanent deletion RPC arguments match Edge calls and uploads cannot race purging', () => {
  for (const functionName of [
    'begin_group_permanent_delete',
    'mark_group_permanent_delete_cleaned',
    'complete_group_permanent_delete',
    'fail_group_permanent_delete'
  ]) {
    assert.match(functionName === 'fail_group_permanent_delete' ? deletionFunction : workflow,
      new RegExp(`'${functionName}'`));
  }
  assert.match(sql, /function public\.begin_group_permanent_delete\(\s*target_room uuid, actor uuid, paths text\[\], deletion_reason text/);
  assert.match(sql, /function public\.mark_group_permanent_delete_cleaned\(target_room uuid, actor uuid\)/);
  assert.match(sql, /function public\.complete_group_permanent_delete\(target_room uuid, actor uuid\)/);
  assert.match(sql, /function public\.fail_group_permanent_delete\(\s*target_room uuid, actor uuid, error_message text/);
  assert.match(sql, /reserve_chat_attachment_upload\(target_room uuid, target_object_id uuid\)/);
  assert.match(sql, /release_chat_attachment_upload\(target_object_id uuid\)/);
  assert.match(sql, /An attachment upload is still in progress/);
  assert.match(sql, /for key share/);
  assert.match(sql, /for update/);
  assert.match(uploadFunction, /rpc\('reserve_chat_attachment_upload'/);
  assert.match(uploadFunction, /rpc\('release_chat_attachment_upload'/);
  assert.match(uploadFunction, /rpc\('chat_can_write_room'/);
});

test('upload Edge Function blocks attachments for inactive groups and schema includes migration', () => {
  assert.match(uploadFunction, /room\.status !== 'active'/);
  assert.match(uploadFunction, /rpc\('chat_can_write_room'/);
  assert.match(app, /getMessages\(room\.id, profile\.is_super_admin\)/);
  assert.match(chat, /\.range\(offset, offset \+ pageSize - 1\)/);
  assert.ok(schema.endsWith(sql));
});
