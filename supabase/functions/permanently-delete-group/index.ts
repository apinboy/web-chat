import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const BUCKET = 'chat-attachments';
const SUPER_ADMIN_ID = '1256920b-010c-4792-b75e-25662ae95355';
const SUPER_ADMIN_EMAIL = 'apinboy@gmail.com';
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

async function listGroupObjects(storage: ReturnType<typeof createClient>['storage'], roomId: string) {
  const paths: string[] = [];
  const visit = async (folder: string): Promise<void> => {
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await storage.from(BUCKET).list(folder, { limit: 1000, offset });
      if (error) throw new Error(`無法列出群組附件：${error.message}`);
      for (const entry of data) {
        const path = folder ? `${folder}/${entry.name}` : entry.name;
        if (!entry.id && !entry.metadata) await visit(path);
        else paths.push(path);
      }
      if (data.length < 1000) break;
    }
  };
  await visit(roomId);
  return paths;
}

async function listDatabaseAttachmentPaths(admin: ReturnType<typeof createClient>, roomId: string) {
  const { data, error } = await admin.from('messages')
    .select('attachment_path')
    .eq('room_id', roomId)
    .not('attachment_path', 'is', null);
  if (error) throw new Error(`無法列出資料庫附件：${error.message}`);
  return [...new Set((data || [])
    .map(row => row.attachment_path)
    .filter((path): path is string => typeof path === 'string' && path.startsWith(`${roomId}/`)))];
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
    return respond(500, { error: 'Permanent deletion is not configured.' });
  }
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: authData, error: authError } = await userClient.auth.getUser(token);
  if (authError || !authData.user) return respond(401, { error: 'Authentication is invalid or expired.' });
  if (authData.user.id !== SUPER_ADMIN_ID ||
      authData.user.email?.toLowerCase() !== SUPER_ADMIN_EMAIL) {
    return respond(403, { error: 'Super administrator permission is required.' });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: room, error: roomError } = await admin.from('rooms')
    .select('id,room_type,status,legal_hold')
    .eq('id', input.room_id)
    .maybeSingle();
  if (roomError) return respond(500, { error: `Could not verify the group: ${roomError.message}` });
  if (!room || room.room_type !== 'private') return respond(404, { error: 'Private group was not found.' });
  if (room.legal_hold) return respond(409, { error: 'Groups under legal hold cannot be permanently deleted.' });

  try {
    let storagePaths = await listGroupObjects(admin.storage, room.id);
    const databasePaths = await listDatabaseAttachmentPaths(admin, room.id);
    let objectPaths = [...new Set([...storagePaths, ...databasePaths])]
      .filter(path => path.startsWith(`${room.id}/`));
    const { error: beginError } = await admin.rpc('begin_group_permanent_delete', {
      target_room: room.id,
      actor: authData.user.id,
      paths: objectPaths,
      deletion_reason: input.reason.trim()
    });
    if (beginError) throw new Error(beginError.message);
    await assertDeletionAllowed(admin, room.id);

    for (let attempt = 0; attempt < 5; attempt++) {
      await assertDeletionAllowed(admin, room.id);
      storagePaths = await listGroupObjects(admin.storage, room.id);
      const freshDatabasePaths = await listDatabaseAttachmentPaths(admin, room.id);
      objectPaths = [...new Set([...storagePaths, ...freshDatabasePaths])]
        .filter(path => path.startsWith(`${room.id}/`));
      const { error: refreshError } = await admin.rpc('begin_group_permanent_delete', {
        target_room: room.id,
        actor: authData.user.id,
        paths: objectPaths,
        deletion_reason: input.reason.trim()
      });
      if (refreshError) throw new Error(refreshError.message);
      await assertDeletionAllowed(admin, room.id);
      for (let index = 0; index < objectPaths.length; index += 100) {
        await assertDeletionAllowed(admin, room.id);
        const { error } = await admin.storage.from(BUCKET).remove(objectPaths.slice(index, index + 100));
        if (error) throw new Error(`附件清理失敗：${error.message}`);
      }
      const remaining = await listGroupObjects(admin.storage, room.id);
      if (!remaining.length) break;
      if (attempt === 4) throw new Error(`仍有 ${remaining.length} 個附件未能清理。`);
    }

    await assertDeletionAllowed(admin, room.id);
    const finalRemaining = await listGroupObjects(admin.storage, room.id);
    if (finalRemaining.length) {
      throw new Error(`Storage 清空驗證失敗，仍有 ${finalRemaining.length} 個附件。`);
    }
    const { error: completeError } = await admin.rpc('complete_group_permanent_delete', {
      target_room: room.id,
      actor: authData.user.id
    });
    if (completeError) throw new Error(completeError.message);
    return respond(200, { deleted: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Permanent deletion failed.';
    const { error: trackingError } = await admin.rpc('fail_group_permanent_delete', {
      target_room: room.id,
      actor: authData.user.id,
      error_message: message
    });
    const suffix = trackingError ? ` Deletion failure could not be recorded: ${trackingError.message}` : '';
    return respond(500, { error: `${message}${suffix}` });
  }
});
