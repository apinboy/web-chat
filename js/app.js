import { signIn, signUp, signOut, getSession, watchAuth } from './auth.js';
import {
  getProfile, listRooms, createRoom, getMyRoomMemberships, getMyJoinRequests,
  requestRoomJoin, getRoomMembers, getRoomJoinRequests, reviewRoomJoinRequest,
  removeRoomMember, setRoomMemberRole, leaveRoom, renameRoom, deleteRoom, listMembers,
  setMemberStatus, setMemberRole
} from './rooms.js';
import { getMessages, sendMessage, getAttachmentUrl, watchMessages, stopWatching } from './chat.js';
import { safeAttachmentName } from './attachment-validation.js';

const el = id => document.getElementById(id);
let user = null;
let profile = null;
let activeRoom = null;
let roomMembership = null;
let joinRequest = null;
let memberships = [];
let joinRequests = [];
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

function hasRoomAccess() {
  return Boolean(activeRoom && (!activeRoom.is_private || roomMembership));
}

function setComposerBusy(busy) {
  sending = busy;
  const disabled = busy || !hasRoomAccess();
  el('message-input').disabled = disabled;
  el('photo-pick').disabled = disabled;
  el('file-pick').disabled = disabled;
  el('photo-input').disabled = disabled;
  el('file-input').disabled = disabled;
  el('attachment-clear').disabled = busy;
  el('send').disabled = disabled;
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

function actionButton(label, action, className = 'secondary') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', () => action().catch(error => notice(error.message)));
  return button;
}

async function refreshGroupManagement() {
  const roomId = activeRoom?.id;
  const manager = ['owner', 'admin'].includes(roomMembership?.role);
  el('manager-controls').hidden = !manager;
  el('join-controls').hidden = Boolean(roomMembership);
  if (!activeRoom?.is_private) {
    el('group-controls').hidden = true;
    return;
  }

  el('group-controls').hidden = false;
  el('leave-room').hidden = !roomMembership || roomMembership.role === 'owner';
  el('join-request').hidden = Boolean(roomMembership);
  el('rename-room-name').value = activeRoom.name;
  if (!roomMembership) {
    const pending = joinRequest?.status === 'pending';
    el('join-request').textContent = pending ? '申請審核中' : '申請加入群組';
    el('join-request').disabled = pending;
    return;
  }
  if (!manager) return;

  const [requests, members] = await Promise.all([
    getRoomJoinRequests(roomId),
    getRoomMembers(roomId)
  ]);
  if (activeRoom?.id !== roomId) return;
  const requestList = el('join-request-list');
  requestList.replaceChildren();
  if (!requests.length) requestList.textContent = '目前沒有待處理申請。';
  for (const request of requests) {
    const item = document.createElement('li');
    item.textContent = request.user_id;
    item.append(
      actionButton('核准', async () => {
        await reviewRoomJoinRequest(request.id, 'approved');
        await refreshRooms();
      }),
      actionButton('拒絕', async () => {
        await reviewRoomJoinRequest(request.id, 'rejected');
        await refreshGroupManagement();
      })
    );
    requestList.append(item);
  }

  const memberList = el('room-member-list');
  memberList.replaceChildren();
  for (const member of members) {
    const item = document.createElement('li');
    item.textContent = `${member.user_id} (${member.role})`;
    if (member.role !== 'owner' && member.user_id !== user.id) {
      if (roomMembership.role === 'owner') {
        item.append(actionButton(member.role === 'admin' ? '降為成員' : '設為管理員', async () => {
          await setRoomMemberRole(roomId, member.user_id, member.role === 'admin' ? 'member' : 'admin');
          await refreshGroupManagement();
        }));
      }
      item.append(actionButton('移除', async () => {
        await removeRoomMember(roomId, member.user_id);
        await refreshGroupManagement();
      }, 'danger'));
    }
    memberList.append(item);
  }
}

async function enterRoom(room) {
  const version = ++roomVersion;
  await stopWatching(channel);
  channel = null;
  activeRoom = room;
  roomMembership = memberships.find(member => member.room_id === room.id) || null;
  joinRequest = joinRequests.find(request => request.room_id === room.id) || null;
  seen.clear();
  el('messages').replaceChildren();
  el('room-title').textContent = room.name;
  setComposerBusy(sending);
  if (room.is_private && !roomMembership) {
    el('messages').textContent = '這是私人群組。核准加入後才能讀取聊天紀錄及傳送訊息。';
  }
  document.querySelectorAll('.rooms button').forEach(button => {
    button.classList.toggle('active', button.dataset.id === room.id);
  });
  await refreshGroupManagement();
  if (version !== roomVersion) return;
  if (!hasRoomAccess()) return;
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
  const [rooms, currentMemberships, currentRequests] = await Promise.all([
    listRooms(),
    getMyRoomMemberships(user.id),
    getMyJoinRequests(user.id)
  ]);
  memberships = currentMemberships;
  joinRequests = currentRequests;
  const list = el('room-list');
  list.replaceChildren();
  for (const room of rooms) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const member = memberships.some(entry => entry.room_id === room.id);
    const pending = joinRequests.some(entry => entry.room_id === room.id && entry.status === 'pending');
    button.textContent = `${room.is_private ? '🔒 ' : ''}${room.name}${room.is_private && !member ? (pending ? '（審核中）' : '（私人）') : ''}`;
    button.dataset.id = room.id;
    button.addEventListener('click', () => enterRoom(room).catch(error => notice(error.message)));
    item.append(button);
    list.append(item);
  }
  if (!rooms.length) list.textContent = '尚無聊天室，請建立第一個。';
  if (activeRoom) {
    const updatedRoom = rooms.find(room => room.id === activeRoom.id);
    if (updatedRoom) await enterRoom(updatedRoom);
    else {
      activeRoom = null;
      await reset();
    }
  } else if (rooms.length) {
    await enterRoom(rooms.find(room => !room.is_private || memberships.some(member => member.room_id === room.id)) || rooms[0]);
  }
}

async function refreshAdminMembers() {
  const list = el('member-list');
  list.replaceChildren();
  const members = await listMembers();
  for (const member of members) {
    const item = document.createElement('li');
    const identity = document.createElement('span');
    identity.textContent = `${member.display_name} · ${member.email || member.id} · ${member.status} · ${member.role}`;
    item.append(identity);
    if (member.id !== user.id) {
      if (member.status === 'pending') {
        item.append(
          actionButton('核准', async () => {
            await setMemberStatus(member.id, 'approved');
            await refreshAdminMembers();
          }),
          actionButton('拒絕', async () => {
            await setMemberStatus(member.id, 'rejected');
            await refreshAdminMembers();
          }, 'danger')
        );
      } else if (member.status === 'approved') {
        item.append(actionButton('停權', async () => {
          await setMemberStatus(member.id, 'suspended');
          await refreshAdminMembers();
        }, 'danger'));
      } else {
        item.append(actionButton('恢復核准', async () => {
          await setMemberStatus(member.id, 'approved');
          await refreshAdminMembers();
        }));
      }
    }
    if (profile.role === 'super_admin' && member.role !== 'super_admin') {
      const role = document.createElement('select');
      for (const [value, label] of [['member', '會員'], ['admin', '管理員']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        option.selected = member.role === value;
        role.append(option);
      }
      role.addEventListener('change', async () => {
        try {
          await setMemberRole(member.id, role.value);
          await refreshAdminMembers();
        } catch (error) {
          notice(error.message);
        }
      });
      item.append(role);
    }
    list.append(item);
  }
}

async function reset() {
  ++roomVersion;
  await stopWatching(channel);
  channel = null;
  activeRoom = null;
  roomMembership = null;
  joinRequest = null;
  seen.clear();
  el('messages').replaceChildren();
  el('room-title').textContent = '選擇聊天室';
  el('group-controls').hidden = true;
  setComposerBusy(sending);
  clearAttachment();
  el('upload-status').textContent = '';
}

async function applySession(session) {
  const id = session?.user?.id || null;
  if (!id) {
    user = null;
    profile = null;
    await reset();
    showAuth();
    return;
  }
  const changed = user?.id !== id;
  user = session.user;
  profile = await getProfile();
  showChat();
  el('chat-layout').hidden = profile.status !== 'approved';
  el('member-admin').hidden = profile.status !== 'approved' || !['admin', 'super_admin'].includes(profile.role);
  if (profile.status !== 'approved') {
    const statusMessage = {
      pending: '帳號正在等待管理員審核；核准前無法使用聊天室。',
      rejected: '帳號審核未通過；如需協助請聯絡管理員。',
      suspended: '帳號目前已停權；如需協助請聯絡管理員。'
    };
    el('member-blocked').textContent = statusMessage[profile.status] || '帳號目前無法使用聊天室。';
    el('member-blocked').hidden = false;
    await reset();
    return;
  }
  el('member-blocked').hidden = true;
  if (changed) {
    await reset();
    await refreshRooms();
  }
  if (profile.role === 'admin' || profile.role === 'super_admin') await refreshAdminMembers();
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
    const room = await createRoom(name, user.id, el('private-room').checked);
    el('room-name').value = '';
    el('private-room').checked = false;
    await refreshRooms();
    await enterRoom(room);
  } catch (error) {
    notice(error.message);
  }
});

el('join-request').addEventListener('click', async () => {
  if (!activeRoom) return;
  try {
    await requestRoomJoin(activeRoom.id);
    await refreshRooms();
  } catch (error) {
    notice(error.message);
  }
});

el('leave-room').addEventListener('click', async () => {
  if (!activeRoom) return;
  try {
    await leaveRoom(activeRoom.id);
    await refreshRooms();
  } catch (error) {
    notice(error.message);
  }
});

el('rename-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!activeRoom) return;
  try {
    await renameRoom(activeRoom.id, el('rename-room-name').value);
    await refreshRooms();
  } catch (error) {
    notice(error.message);
  }
});

el('delete-room').addEventListener('click', async () => {
  if (!activeRoom || !confirm(`確定刪除「${activeRoom.name}」及其聊天紀錄？`)) return;
  try {
    await deleteRoom(activeRoom.id);
    activeRoom = null;
    await refreshRooms();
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
