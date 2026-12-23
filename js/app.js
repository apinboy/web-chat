import { signIn, signUp, signOut, getSession, watchAuth } from './auth.js';
import { listRooms, createRoom } from './rooms.js';
import { getMessages, sendMessage, getAttachmentUrl, watchMessages, stopWatching } from './chat.js';
import { safeAttachmentName } from './attachment-validation.js';

const el = id => document.getElementById(id);
let user = null;
let activeRoom = null;
let channel = null;
let roomVersion = 0;
let sending = false;
const seen = new Set();

function notice(text = '') {
  el('notice').textContent = text;
}

function showAuth() {
  el('auth-panel').hidden = false;
  el('chat-panel').hidden = true;
  el('identity').hidden = true;
}

function showChat() {
  el('auth-panel').hidden = true;
  el('chat-panel').hidden = false;
  el('identity').hidden = false;
  el('who').textContent = user.user_metadata?.display_name || user.email || '使用者';
}

function setComposerBusy(busy) {
  sending = busy;
  el('message-input').disabled = busy || !activeRoom;
  el('photo-pick').disabled = busy || !activeRoom;
  el('file-pick').disabled = busy || !activeRoom;
  el('photo-input').disabled = busy || !activeRoom;
  el('file-input').disabled = busy || !activeRoom;
  el('attachment-clear').disabled = busy;
  el('send').disabled = busy || !activeRoom;
  el('send').textContent = busy ? '傳送中…' : '傳送';
  el('logout').disabled = busy;
}

function currentAttachment() {
  return el('photo-input').files[0] || el('file-input').files[0] || null;
}

function updateAttachmentLabel() {
  const file = currentAttachment();
  el('attachment-name').textContent = file ? `已選取：${file.name}` : '';
  el('attachment-clear').hidden = !file;
}

function clearAttachment() {
  el('photo-input').value = '';
  el('file-input').value = '';
  updateAttachmentLabel();
}

function setAttachmentPicker(input, other) {
  input.addEventListener('change', () => {
    if (input.files.length) other.value = '';
    updateAttachmentLabel();
  });
}

async function setFreshImageUrl(image, message, retries = 1) {
  image.onerror = async () => {
    if (retries > 0) {
      try {
        await setFreshImageUrl(image, message, retries - 1);
        return;
      } catch (error) {
        notice(`無法載入圖片附件：${error.message}`);
        return;
      }
    }
    notice(`無法載入圖片：${message.attachment_name || '附件'}`);
  };
  image.src = await getAttachmentUrl(message);
}

function showImagePreview(message, image) {
  const dialog = el('image-dialog');
  image.addEventListener('click', async () => {
    notice();
    try {
      await setFreshImageUrl(el('image-preview'), message);
      dialog.showModal();
    } catch (error) {
      notice(`無法預覽附件：${error.message}`);
    }
  });
}

function renderAttachment(message, box) {
  if (!message.attachment_path) return;
  const attachment = document.createElement('div');
  attachment.className = 'message-attachment';
  const isImage = message.attachment_mime?.startsWith('image/');

  if (isImage) {
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'thumbnail-button';
    preview.setAttribute('aria-label', `放大預覽：${message.attachment_name || '聊天圖片'}`);
    const image = document.createElement('img');
    image.className = 'message-thumbnail';
    image.alt = message.attachment_name || '聊天圖片附件';
    image.loading = 'lazy';
    showImagePreview(message, preview);
    preview.append(image);
    attachment.append(preview);
    setFreshImageUrl(image, message).catch(error => {
      notice(`無法載入附件：${error.message}`);
    });
  } else {
    const name = document.createElement('span');
    name.className = 'download-name';
    name.textContent = message.attachment_name || '附件';
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'download-button';
    download.textContent = '⬇️ 下載';
    download.addEventListener('click', async () => {
      notice();
      download.disabled = true;
      try {
        const url = await getAttachmentUrl(message, true);
        const response = await fetch(url);
        if (!response.ok) throw new Error(`下載請求失敗（HTTP ${response.status}）。`);
        const objectUrl = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = safeAttachmentName(message.attachment_name || 'attachment');
        link.rel = 'noopener';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      } catch (error) {
        notice(`附件下載失敗：${error.message}`);
      } finally {
        download.disabled = false;
      }
    });
    attachment.append(name, download);
  }

  box.append(attachment);
}

function renderMessage(message) {
  if (!activeRoom || message.room_id !== activeRoom.id || seen.has(message.id)) return;
  seen.add(message.id);
  const box = document.createElement('article');
  box.className = `message${message.user_id === user?.id ? ' mine' : ''}`;
  const meta = document.createElement('small');
  const time = new Date(message.created_at).toLocaleString('zh-TW');
  meta.textContent = `${message.sender_name} · ${time}`;
  box.append(meta);

  if (message.content) {
    const text = document.createElement('p');
    text.textContent = message.content;
    box.append(text);
  }
  renderAttachment(message, box);
  el('messages').append(box);
  el('messages').scrollTop = el('messages').scrollHeight;
}

async function enterRoom(room) {
  const version = ++roomVersion;
  await stopWatching(channel);
  channel = null;
  activeRoom = room;
  seen.clear();
  el('messages').replaceChildren();
  el('room-title').textContent = room.name;
  setComposerBusy(sending);
  document.querySelectorAll('.rooms button').forEach(button => {
    button.classList.toggle('active', button.dataset.id === room.id);
  });
  channel = watchMessages(room.id, renderMessage);
  try {
    const rows = await getMessages(room.id);
    if (version !== roomVersion) return;
    for (const row of rows) renderMessage(row);
  } catch (error) {
    notice(error.message);
  }
}

async function refreshRooms() {
  const rooms = await listRooms();
  const list = el('room-list');
  list.replaceChildren();
  for (const room of rooms) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = room.name;
    button.dataset.id = room.id;
    button.addEventListener('click', () => enterRoom(room).catch(error => notice(error.message)));
    item.append(button);
    list.append(item);
  }
  if (!rooms.length) list.textContent = '尚無聊天室，請建立第一個。';
  else if (!activeRoom) await enterRoom(rooms[0]);
}

async function reset() {
  ++roomVersion;
  await stopWatching(channel);
  channel = null;
  activeRoom = null;
  seen.clear();
  el('messages').replaceChildren();
  el('room-title').textContent = '選擇聊天室';
  setComposerBusy(sending);
  clearAttachment();
  el('upload-status').textContent = '';
}

async function applySession(session) {
  const id = session?.user?.id || null;
  if (!id) {
    user = null;
    await reset();
    showAuth();
    return;
  }
  const changed = user?.id !== id;
  user = session.user;
  showChat();
  if (changed) {
    await reset();
    await refreshRooms();
  }
}

el('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  notice();
  try {
    await signIn(el('email').value.trim(), el('password').value);
  } catch (error) {
    notice(error.message);
  }
});

el('signup').addEventListener('click', async () => {
  notice();
  const form = el('auth-form');
  if (!form.reportValidity()) return;
  try {
    const result = await signUp(el('email').value.trim(), el('password').value, el('nickname').value.trim());
    notice(result.session ? '註冊成功，已登入。' : '請前往信箱驗證後再登入。');
  } catch (error) {
    notice(error.message);
  }
});

el('logout').addEventListener('click', async () => {
  try {
    await signOut();
  } catch (error) {
    notice(error.message);
  }
});

el('room-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!user) return;
  notice();
  const name = el('room-name').value.trim();
  if (!name) return;
  try {
    const room = await createRoom(name, user.id);
    el('room-name').value = '';
    await refreshRooms();
    await enterRoom(room);
  } catch (error) {
    notice(error.message);
  }
});

setAttachmentPicker(el('photo-input'), el('file-input'));
setAttachmentPicker(el('file-input'), el('photo-input'));
el('photo-pick').addEventListener('click', () => el('photo-input').click());
el('file-pick').addEventListener('click', () => el('file-input').click());
el('attachment-clear').addEventListener('click', clearAttachment);
el('image-close').addEventListener('click', () => el('image-dialog').close());
el('image-dialog').addEventListener('click', event => {
  if (event.target === el('image-dialog')) el('image-dialog').close();
});
el('image-dialog').addEventListener('close', () => {
  el('image-preview').removeAttribute('src');
});

el('message-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (sending || !user || !activeRoom) return;
  const content = el('message-input').value;
  const file = currentAttachment();
  if (!content.trim() && !file) {
    notice('請輸入訊息或選擇附件。');
    return;
  }

  const room = activeRoom;
  notice();
  setComposerBusy(true);
  el('upload-status').textContent = file ? '附件上傳中，請稍候…' : '訊息傳送中…';
  try {
    await sendMessage(room.id, user, content, file);
    el('message-input').value = '';
    clearAttachment();
  } catch (error) {
    notice(error.message);
  } finally {
    el('upload-status').textContent = '';
    setComposerBusy(false);
    el('message-input').focus();
  }
});

(async () => {
  try {
    const session = await getSession();
    await applySession(session);
    watchAuth(session => {
      applySession(session).catch(error => notice(error.message));
    });
  } catch (error) {
    notice(error.message);
    showAuth();
  }
})();
