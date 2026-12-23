import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { describeAttachment } from './attachment-validation.ts';

const BUCKET = 'chat-attachments';
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_REQUEST_SIZE = MAX_FILE_SIZE + 65536;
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

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return respond(405, { error: 'Method not allowed.' });

  const authorization = request.headers.get('Authorization');
  const token = authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return respond(401, { error: 'Authentication is required.' });
  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_SIZE) {
    return respond(413, { error: 'Attachments must not exceed 10 MB.' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return respond(500, { error: 'Attachment upload is not configured.' });
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: authData, error: authError } = await userClient.auth.getUser(token);
  if (authError || !authData.user) return respond(401, { error: 'Authentication is invalid or expired.' });

  const { data: profile, error: profileError } = await userClient.from('profiles')
    .select('status')
    .eq('id', authData.user.id)
    .maybeSingle();
  if (profileError) return respond(500, { error: 'Could not verify membership status.' });
  if (profile?.status !== 'approved') return respond(403, { error: 'An approved membership is required.' });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return respond(400, { error: 'Expected multipart form data.' });
  }

  const roomId = form.get('room_id');
  const objectId = form.get('object_id');
  const file = form.get('file');
  if (form.getAll('room_id').length !== 1 || form.getAll('object_id').length !== 1 ||
      form.getAll('file').length !== 1 || typeof roomId !== 'string' || typeof objectId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectId) ||
      !(file instanceof File)) {
    return respond(400, { error: 'A valid room, object ID, and one file are required.' });
  }
  if (file.size > MAX_FILE_SIZE) return respond(413, { error: 'Attachments must not exceed 10 MB.' });

  let details: Awaited<ReturnType<typeof describeAttachment>>;
  try {
    details = await describeAttachment(file);
  } catch (error) {
    return respond(400, { error: error instanceof Error ? error.message : 'Unsupported attachment.' });
  }
  if (!details) return respond(400, { error: 'A file is required.' });

  const { data: room, error: roomError } = await userClient.from('rooms')
    .select('id,is_private')
    .eq('id', roomId)
    .maybeSingle();
  if (roomError) return respond(500, { error: 'Could not verify the chat room.' });
  if (!room) return respond(404, { error: 'Chat room was not found.' });
  if (room.is_private) {
    const { data: membership, error: membershipError } = await userClient.from('room_members')
      .select('room_id')
      .eq('room_id', room.id)
      .eq('user_id', authData.user.id)
      .maybeSingle();
    if (membershipError) return respond(500, { error: 'Could not verify private room membership.' });
    if (!membership) return respond(403, { error: 'Private room membership is required.' });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const path = `${room.id}/${authData.user.id}/${objectId}.${details.extension}`;
  const verifiedFile = new File([file], details.name, {
    type: details.mime,
    lastModified: file.lastModified
  });
  const { error: uploadError } = await admin.storage.from(BUCKET).upload(path, verifiedFile, {
    contentType: details.mime,
    upsert: false,
    metadata: {
      uploader_id: authData.user.id,
      room_id: room.id
    }
  });
  if (uploadError) return respond(400, { error: uploadError.message });

  return respond(201, {
    path,
    name: details.name,
    mime: details.mime,
    size: details.size
  });
});
