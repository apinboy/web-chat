import { db } from './supabase.js';
import { describeAttachment, isExpectedPath, safeAttachmentName } from './attachment-validation.js';

const BUCKET = 'chat-attachments';
const SIGNED_URL_TTL_SECONDS = 60;

export async function getMessages(roomId, includeAll = false) {
  const columns = 'id,room_id,user_id,sender_name,content,created_at,attachment_path,attachment_name,attachment_mime,attachment_size';
  if (!includeAll) {
    const { data, error } = await db.from('messages')
      .select(columns)
      .eq('room_id', roomId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    return data.reverse();
  }

  const messages = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.from('messages')
      .select(columns)
      .eq('room_id', roomId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    messages.push(...data);
    if (data.length < pageSize) return messages;
  }
}

export async function sendMessage(roomId, user, content, file) {
  const text = content.trim();
  if (!text && !file) throw new Error('請輸入訊息或選擇附件。');

  const details = await describeAttachment(file);
  const messageId = crypto.randomUUID();
  let uploadedPath = null;
  let retainUpload = false;
  try {
    if (file) {
      const objectId = crypto.randomUUID();
      uploadedPath = `${roomId}/${user.id}/${objectId}.${details.extension}`;
      const form = new FormData();
      form.append('room_id', roomId);
      form.append('object_id', objectId);
      form.append('file', file);
      const { data: uploaded, error: uploadError } = await db.functions.invoke('upload-chat-attachment', {
        body: form
      });
      if (uploadError) throw uploadError;
      if (!uploaded?.path || uploaded.mime !== details.mime || uploaded.size !== details.size) {
        throw new Error('附件上傳驗證回應無效。');
      }
      if (uploaded.path !== uploadedPath || !isExpectedPath(uploaded.path, roomId, user.id)) {
        throw new Error('附件上傳回傳路徑無效，請聯絡管理員檢查孤立附件。');
      }
      details.name = uploaded.name;
      details.mime = uploaded.mime;
      details.size = uploaded.size;
    }

    const sender_name = user.user_metadata?.display_name || user.email?.split('@')[0] || '使用者';
    let insertResult;
    try {
      insertResult = await db.from('messages').insert({
        room_id: roomId,
        id: messageId,
        user_id: user.id,
        sender_name,
        content: text,
        attachment_path: uploadedPath,
        attachment_name: details?.name ?? null,
        attachment_mime: details?.mime ?? null,
        attachment_size: details?.size ?? null
      });
    } catch (error) {
      retainUpload = Boolean(uploadedPath);
      throw new Error(`${error.message}；無法確認訊息是否已寫入，因此保留附件避免破壞已送出的訊息。`);
    }
    const { error } = insertResult;
    if (error) {
      const { data: persisted, error: verifyError } = await db.from('messages')
        .select('id,attachment_path')
        .eq('id', messageId)
        .maybeSingle();
      if (verifyError) {
        retainUpload = Boolean(uploadedPath);
        throw new Error(`${error.message}；無法確認訊息是否已寫入，因此保留附件避免破壞已送出的訊息。`);
      }
      if (persisted) {
        if (persisted.attachment_path === uploadedPath) return;
        retainUpload = Boolean(uploadedPath);
        throw new Error('訊息 ID 已存在但附件不符；為避免刪除已引用檔案，附件已保留。');
      }
      if (!Number.isInteger(error.status) || error.status < 400 || error.status >= 500) {
        retainUpload = Boolean(uploadedPath);
        throw new Error(`${error.message}；訊息寫入結果不確定，因此保留附件避免破壞已送出的訊息。`);
      }
      throw error;
    }
  } catch (error) {
    if (uploadedPath && !retainUpload) {
      const { error: cleanupError } = await db.storage.from(BUCKET).remove([uploadedPath]);
      if (cleanupError) {
        throw new Error(`${error.message}；清理未使用的附件也失敗：${cleanupError.message}`);
      }
    }
    throw error;
  }
}

export async function getAttachmentUrl(message, download = false) {
  if (!isExpectedPath(message.attachment_path, message.room_id, message.user_id)) {
    throw new Error('附件路徑無效，無法存取。');
  }
  const options = download ? { download: safeAttachmentName(message.attachment_name || 'attachment') } : undefined;
  const { data, error } = await db.storage.from(BUCKET)
    .createSignedUrl(message.attachment_path, SIGNED_URL_TTL_SECONDS, options);
  if (error) throw error;
  return data.signedUrl;
}

export function watchMessages(roomId, onInsert) {
  return db.channel(`messages-${roomId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `room_id=eq.${roomId}` }, payload => onInsert(payload.new))
    .subscribe();
}

export async function stopWatching(channel) {
  if (channel) await db.removeChannel(channel);
}
