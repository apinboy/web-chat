import { db } from './supabase.js';

const BUCKET = 'chat-attachments';
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const SIGNED_URL_TTL_SECONDS = 300;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_TYPES = {
  jpg: { mime: 'image/jpeg', image: true },
  jpeg: { mime: 'image/jpeg', image: true },
  png: { mime: 'image/png', image: true },
  webp: { mime: 'image/webp', image: true },
  pdf: { mime: 'application/pdf' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  zip: { mime: 'application/zip', alternateMime: 'application/x-zip-compressed' }
};

function safeFileName(name) {
  return name
    .replace(/[\\/]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 255) || 'attachment';
}

function describeAttachment(file) {
  if (!file) return null;
  if (file.size < 1 || file.size > MAX_FILE_SIZE) {
    throw new Error('附件大小必須大於 0 且不超過 10 MB。');
  }

  const extension = file.name.split('.').pop()?.toLowerCase() || '';
  const type = FILE_TYPES[extension];
  if (!type) {
    throw new Error('僅支援 JPG、PNG、WebP、PDF、DOCX、XLSX 與 ZIP 檔案。');
  }
  if (file.type && file.type !== 'application/octet-stream' && file.type !== type.mime && file.type !== type.alternateMime) {
    throw new Error('檔案類型與副檔名不符，請確認後重新選擇。');
  }

  return { extension, mime: type.mime, image: Boolean(type.image), name: safeFileName(file.name), size: file.size };
}

function isExpectedPath(path, roomId, userId) {
  const expression = new RegExp(`^${UUID}/${UUID}/${UUID}\\.(jpg|jpeg|png|webp|pdf|docx|xlsx|zip)$`, 'i');
  const match = expression.exec(path || '');
  return Boolean(match && path.startsWith(`${roomId}/${userId}/`));
}

export async function getMessages(roomId) {
  const { data, error } = await db.from('messages')
    .select('id,room_id,user_id,sender_name,content,created_at,attachment_path,attachment_name,attachment_mime,attachment_size')
    .eq('room_id', roomId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;
  return data.reverse();
}

export async function sendMessage(roomId, user, content, file) {
  const text = content.trim();
  if (!text && !file) throw new Error('請輸入訊息或選擇附件。');

  const details = describeAttachment(file);
  let uploadedPath = null;
  try {
    if (file) {
      const path = `${roomId}/${user.id}/${crypto.randomUUID()}.${details.extension}`;
      const { error: uploadError } = await db.storage.from(BUCKET).upload(path, file, {
        contentType: details.mime,
        upsert: false
      });
      if (uploadError) throw uploadError;
      uploadedPath = path;
    }

    const sender_name = user.user_metadata?.display_name || user.email?.split('@')[0] || '使用者';
    const { error } = await db.from('messages').insert({
      room_id: roomId,
      user_id: user.id,
      sender_name,
      content: text,
      attachment_path: uploadedPath,
      attachment_name: details?.name ?? null,
      attachment_mime: details?.mime ?? null,
      attachment_size: details?.size ?? null
    });
    if (error) throw error;
  } catch (error) {
    if (uploadedPath) {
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
  const options = download ? { download: safeFileName(message.attachment_name || 'attachment') } : undefined;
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
