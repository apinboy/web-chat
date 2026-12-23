import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isCurrentSuperAdmin } from './authorization.mjs';
import { isGroupObjectPath } from './storage-listing.mjs';
import { executeGroupDeletion } from './workflow.mjs';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

function logError(event: string, error: unknown, context: Record<string, unknown> = {}) {
  console.error(JSON.stringify({
    event,
    ...context,
    error: error instanceof Error ? error.message : String(error)
  }));
}

async function listDatabaseAttachmentPaths(admin: ReturnType<typeof createClient>, roomId: string) {
  const paths = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await admin.from('messages')
      .select('attachment_path')
      .eq('room_id', roomId)
      .not('attachment_path', 'is', null)
      .order('id', { ascending: true })
      .range(offset, offset + 999);
    if (error) throw new Error(`Database attachment listing failed: ${error.message}`);
    for (const row of data || []) {
      if (typeof row.attachment_path !== 'string' || !isGroupObjectPath(row.attachment_path, roomId)) {
        throw new Error(`Database returned an invalid attachment path for group ${roomId}.`);
      }
      paths.add(row.attachment_path);
    }
    if (!data || data.length < 1000) return [...paths];
  }
}

async function assertDeletionAllowed(admin: ReturnType<typeof createClient>, roomId: string) {
  const { data, error } = await admin.from('rooms')
    .select('id,status,legal_hold,room_type')
    .eq('id', roomId)
    .maybeSingle();
  if (error) throw new Error(`無法重新驗證清理權限：${error.message}`);
  if (!data || data.room_type !== 'private') throw new Error('私人群組不存在。');
  if (data.legal_hold) throw new Error('清理期間偵測到資料保留，已停止永久刪除。');
  if (data.status !== 'purging') throw new Error('群組未處於永久刪除清理狩態。');
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return respond(405, { error: 'Method not allowed.' });

  const token = request.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return respond(401, { error: 'Authentication is required.' });
  let input: { room_id?: unknown; reason?: unknown };
  try {
    input = await request.json();
  } catch {
    return respond(400, { error: 'Expected JSON request data.' });
  }
  if (typeof input.room_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.room_id)) {
    return respond(400, { error: 'A valid group ID is required.' });
  }
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1000) {
    return respond(400, { error: 'A deletion reason is required.' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    logError('configuration_missing', new Error('Required Supabase server configuration is missing.'));
    return respond(500, { error: 'Permanent deletion is not configured.' });
  }
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: authData, error: authError } = await userClient.auth.getUser(token);
  if (authError || !authData.user) {
    if (authError) logError('auth_failed', authError);
    return respond(401, { error: 'Authentication is invalid or expired.' });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: helperResult, error: helperError } = await userClient.rpc('chat_is_super_admin');
  if (helperError) {
    logError('super_admin_check_failed', helperError, { actor_id: authData.user.id });
    return respond(500, { error: 'Unable to verify administrative access.' });
  }
  const { data: profile, error: profileError } = await admin.from('member_profiles')
    .select('user_id,status,is_super_admin')
    .eq('user_id', authData.user.id)
    .maybeSingle();
  if (profileError) {
    logError('member_profile_check_failed', profileError, { actor_id: authData.user.id });
    return respond(500, { error: 'Unable to verify administrative access.' });
  }
  if (!isCurrentSuperAdmin(authData.user, profile, helperResult)) {
    logError('super_admin_access_denied', new Error('Current user is not an approved super administrator.'), {
      actor_id: authData.user.id,
      member_status: profile?.status ?? null,
      is_super_admin: profile?.is_super_admin ?? false
    });
    return respond(403, { error: 'Administrative access is required.' });
  }

  const { data: room, error: roomError } = await admin.from('rooms')
    .select('id,room_type,status,legal_hold')
    .eq('id', input.room_id)
    .maybeSingle();
  if (roomError) {
    logError('group_lookup_failed', roomError, { room_id: input.room_id });
    return respond(500, { error: 'Unable to start permanent deletion.' });
  }
  if (!room || room.room_type !== 'private') return respond(404, { error: 'Private group is unavailable.' });
  if (room.legal_hold) return respond(409, { error: 'This group cannot be permanently deleted.' });

  try {
    await executeGroupDeletion({
      admin,
      roomId: room.id,
      actorId: authData.user.id,
      reason: input.reason.trim(),
      listDatabasePaths: () => listDatabaseAttachmentPaths(admin, room.id),
      assertDeletionAllowed: () => assertDeletionAllowed(admin, room.id)
    });
    return respond(200, { deleted: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Permanent deletion failed.';
    logError('permanent_deletion_failed', error, {
      room_id: room.id,
      actor_id: authData.user.id
    });
    const { error: trackingError } = await admin.rpc('fail_group_permanent_delete', {
      target_room: room.id,
      actor: authData.user.id,
      error_message: message
    });
    if (trackingError) {
      logError('permanent_deletion_failure_tracking_failed', trackingError, {
        room_id: room.id,
        actor_id: authData.user.id
      });
    }
    return respond(500, { error: 'Permanent deletion failed. Please retry or contact an administrator.' });
  }
});
