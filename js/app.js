import { signIn, signUp, signOut, getSession, watchAuth } from './auth.js';
import {
  getMyProfile, listRooms, requestPrivateGroup, requestGroupMembership, createPrivateGroup,
  setMemberStatus, rejectGroupRequest, reviewJoinRequest, removeGroupMember, renameGroup,
  setGroupState, setLegalHold, permanentlyDeleteGroup, listMembers, listApprovedProfiles,
  listPrivateGroupRequests, listJoinRequests, listRoomMembers, listRoomAudit, listProfiles,
  listDiscoverableGroups, listMemberAudit
} from './rooms.js';
import { getMessages, sendMessage, getAttachmentUrl, watchMessages, stopWatching } from './chat.js';
import { safeAttachmentName } from './attachment-validation.js';
import { loadRoomContent } from './room-loading.mjs';

const el = id => document.getElementById(id);
let user = null;
let profile = null;
let activeRoom = null;
let activeRoomRole = null;
let channel = null;
let roomVersion = 0;
let sending = false;
const seen = new Set();

function notice(text = '') {
  el('notice').textContent = text;
}

function showAuth() {
  el('auth-panel').hidden = false;
  el('approval-panel').hidden = true;
  el('chat-panel').hidden = true;
  el('identity').hidden = true;
}

function showApproval() {
  el('auth-panel').hidden = true;
  el('approval-panel').hidden = false;
  el('chat-panel').hidden = true;
  el('identity').hidden = false;
  el('who').textContent = user.user_metadata?.display_name || user.email || '使用者';
  const messages = {
    pending: '你的會員申請正在等待最高管理員審核，核准後即可使用聊天室。',
    rejected: '你的會員申請未獲核准，請聯絡最高管理員。',
    suspended: '你的會員資格目前已停權，請聯絡最高管理員。'
  };
  el('approval-message').textContent = messages[profile.status] || '目前無法使用聊天室。';
}

function showChat() {
  el('auth-panel').hidden = true;
  el('approval-panel').hidden = true;
  el('chat-panel').hidden = false;
  el('identity').hidden = false;
  el('who').textContent = profile.display_name || user.email || '使用者';
  el('superadmin-panel').hidden = !profile.is_super_admin;
  el('group-request-panel').hidden = profile.is_super_admin;
  el('discover-panel').hidden = profile.is_super_admin;
}

function canWriteActiveRoom() {
  if (!user || profile?.status !== 'approved' || activeRoom?.status !== 'active') return false;
  return activeRoom.room_type === 'public' || activeRoomRole === 'admin' || activeRoomRole === 'member';
}

function setComposerBusy(busy) {
  sending = busy;
  const enabled = !busy && canWriteActiveRoom();
  el('message-input').disabled = !enabled;
  el('photo-pick').disabled = !enabled;
  el('file-pick').disabled = !enabled;
  el('photo-input').disabled = !enabled;
  el('file-input').disabled = !enabled;
  el('attachment-clear').disabled = busy;
  el('send').disabled = !enabled;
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
    setFreshImageUrl(image, message).catch(error => notice(`無法載入附件：${error.message}`));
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

function addText(parent, text, className = '') {
  const node = document.createElement('span');
  node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function addAction(parent, text, action, danger = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  if (danger) button.className = 'danger';
  button.addEventListener('click', async () => {
    try {
      await action();
      notice();
      await refreshRooms();
    } catch (error) {
      notice(error.message);
    }
  });
  parent.append(button);
  return button;
}

function askReason(message) {
  const reason = window.prompt(message);
  if (reason === null || !reason.trim()) return null;
  return reason.trim();
}

async function refreshGroupAdminPanel(version = roomVersion) {
  const room = activeRoom;
  const role = activeRoomRole;
  const isPrivate = room?.room_type === 'private';
  const isAdmin = role === 'admin';
  const isSuperAdmin = profile.is_super_admin;
  const canManage = isAdmin || isSuperAdmin;
  el('group-admin-panel').hidden = !isPrivate || !canManage;
  if (!isPrivate || !canManage) return;

  el('rename-name').value = room.name;
  el('rename-form').hidden = !(isAdmin || isSuperAdmin) || room.status !== 'active';
  const [requests, members, audit] = await Promise.all([
    listJoinRequests(room.id),
    listRoomMembers(room.id),
    listRoomAudit(room.id)
  ]);
  if (version !== roomVersion || activeRoom?.id !== room.id) return;
  const applicantProfiles = await listProfiles(requests.map(request => request.user_id));
  const memberProfiles = await listProfiles(members.map(member => member.user_id));
  if (version !== roomVersion || activeRoom?.id !== room.id) return;
  const applicantNames = new Map(applicantProfiles.map(item => [item.user_id, item.display_name || item.email]));
  const memberNames = new Map(memberProfiles.map(item => [item.user_id, item.display_name || item.email]));

  const requestList = el('join-request-list');
  requestList.replaceChildren();
  for (const request of requests) {
    const row = document.createElement('li');
    row.className = 'admin-row';
    addText(row, `${applicantNames.get(request.user_id) || request.user_id}：${request.reason}`);
    if (room.status === 'active') {
      addAction(row, '核准', () => reviewJoinRequest(request.id, true));
      addAction(row, '拒絕', () => reviewJoinRequest(request.id, false), true);
    }
    requestList.append(row);
  }
  if (!requests.length) requestList.textContent = '目前沒有待審核申請。';

  const memberList = el('member-list');
  memberList.replaceChildren();
  for (const member of members) {
    const row = document.createElement('li');
    row.className = 'admin-row';
    addText(row, `${memberNames.get(member.user_id) || member.user_id}（${member.role}）`);
    if (room.status === 'active' &&
        (isSuperAdmin || (member.role === 'member' && member.user_id !== user.id))) {
      addAction(row, '移除', () => removeGroupMember(room.id, member.user_id), true);
    }
    memberList.append(row);
  }
  if (!members.length) memberList.textContent = '目前沒有群組成員。';

  const auditList = el('audit-list');
  auditList.replaceChildren();
  for (const entry of audit) {
    const row = document.createElement('li');
    const reason = entry.reason ? `：${entry.reason}` : '';
    addText(row, `${new Date(entry.created_at).toLocaleString('zh-TW')} · ${entry.action}${reason}`);
    auditList.append(row);
  }
  if (!audit.length) auditList.textContent = '尚無管理紀錄。';
}

async function refreshSuperAdminPanel() {
  if (!profile.is_super_admin) return;
  const [members, approved, requests, rooms, memberAudit] = await Promise.all([
    listMembers(),
    listApprovedProfiles(),
    listPrivateGroupRequests(),
    listRooms(),
    listMemberAudit()
  ]);

  const adminSelect = el('create-group-admins');
  const selectedIds = [...adminSelect.selectedOptions].map(option => option.value);
  adminSelect.replaceChildren();
  for (const person of approved) {
    const option = document.createElement('option');
    option.value = person.user_id;
    option.textContent = `${person.display_name || person.email} (${person.email})`;
    option.selected = selectedIds.includes(person.user_id);
    adminSelect.append(option);
  }

  const memberList = el('member-management-list');
  memberList.replaceChildren();
  for (const member of members) {
    const row = document.createElement('li');
    row.className = 'admin-row';
    addText(row, `${member.display_name || member.email} · ${member.status}`);
    if (member.user_id !== user.id) {
      const actions = member.status === 'approved'
        ? [['停權', 'suspended'], ['拒絕', 'rejected']]
        : member.status === 'pending'
          ? [['核准', 'approved'], ['拒絕', 'rejected']]
          : [['核准 / 恢復', 'approved']];
      for (const [label, status] of actions) {
        addAction(row, label, async () => {
          const reason = askReason(`${label}會員原因`);
          if (!reason) return;
          await setMemberStatus(member.user_id, status, reason);
        }, status !== 'approved');
      }
    }
    memberList.append(row);
  }
  if (!members.length) memberList.textContent = '目前沒有會員。';
  const memberAuditList = el('member-audit-list');
  memberAuditList.replaceChildren();
  for (const entry of memberAudit) {
    const row = document.createElement('li');
    row.className = 'admin-row';
    addText(row, `${new Date(entry.created_at).toLocaleString('zh-TW')} · ${entry.user_id} · ${entry.old_status} → ${entry.new_status}：${entry.reason}`);
    memberAuditList.append(row);
  }
  if (!memberAudit.length) memberAuditList.textContent = '尚無會員管理紀錄。';

  const applicationList = el('group-application-list');
  applicationList.replaceChildren();
  const requestProfiles = await listProfiles(requests.map(request => request.requested_by));
  const requesterNames = new Map(requestProfiles.map(person => [person.user_id, person.display_name || person.email]));
  for (const request of requests) {
    const row = document.createElement('li');
    row.className = 'admin-row';
    addText(row, `${request.name} · ${requesterNames.get(request.requested_by) || request.requested_by}：${request.reason}`);
    const admin = document.createElement('select');
    admin.setAttribute('aria-label', `指定 ${request.name} 群組管理員`);
    for (const person of approved) {
      const option = document.createElement('option');
      option.value = person.user_id;
      option.textContent = person.display_name || person.email;
      admin.append(option);
    }
    row.append(admin);
    addAction(row, '核准並建立', () => createPrivateGroup(request.name, [admin.value], request.id));
    addAction(row, '拒絕', async () => {
      const reason = askReason('拒絕建群申請原因');
      if (reason) await rejectGroupRequest(request.id, reason);
    }, true);
    applicationList.append(row);
  }
  if (!requests.length) applicationList.textContent = '目前沒有待審核建群申請。';

  const managed = el('managed-group-list');
  managed.replaceChildren();
  for (const room of rooms.filter(item => item.room_type === 'private')) {
    const row = document.createElement('li');
    row.className = 'admin-row';
    addText(row, `${room.name} · ${room.status}${room.legal_hold ? ' · 資料保留中' : ''}`);
    addAction(row, '檢視', () => enterRoom(room));
    if (room.status === 'active') {
      addAction(row, '封鎖', async () => {
        const reason = askReason('封鎖群組原因');
        if (reason) await setGroupState(room.id, 'locked', reason);
      }, true);
      addAction(row, '軟刪除', async () => {
        const reason = askReason('軟刪除群組原因');
        if (reason) await setGroupState(room.id, 'deleted', reason);
      }, true);
    } else if (room.status === 'locked' || room.status === 'deleted') {
      addAction(row, '解鎖 / 恢復', async () => {
        const reason = askReason('解鎖或恢復群組原因');
        if (reason) await setGroupState(room.id, 'active', reason);
      });
    }
    addAction(row, room.legal_hold ? '解除保留' : '啟用保留', async () => {
      const reason = askReason(room.legal_hold ? '解除資料保留原因' : '啟用資料保留原因');
      if (reason) await setLegalHold(room.id, !room.legal_hold, reason);
    }, room.legal_hold);
    if (!room.legal_hold) {
      addAction(row, '永久刪除', async () => {
        if (!window.confirm(`確定永久刪除「${room.name}」及所有訊息、成員與附件？此操作無法復原。`)) return;
        if (!window.confirm('再次確認：永久刪除所有群組資料與 Storage 附件？')) return;
        const reason = askReason('永久刪除原因');
        if (reason) await permanentlyDeleteGroup(room.id, reason);
      }, true);
    }
    managed.append(row);
  }
  if (!managed.childElementCount) managed.textContent = '目前沒有私人群組。';
}

async function enterRoom(room) {
  const version = ++roomVersion;
  await stopWatching(channel);
  if (version !== roomVersion) return;
  channel = null;
  activeRoom = room;
  activeRoomRole = null;
  seen.clear();
  el('messages').replaceChildren();
  notice();
  el('room-title').textContent = `${room.name}${room.status !== 'active' ? ` · ${room.status}` : ''}`;
  setComposerBusy(sending);
  document.querySelectorAll('.rooms button').forEach(button => {
    button.classList.toggle('active', button.dataset.id === room.id);
  });
  channel = watchMessages(room.id, renderMessage);
  try {
    if (room.room_type === 'private') {
      const members = await listRoomMembers(room.id);
      if (version !== roomVersion) return;
      activeRoomRole = members.find(member => member.user_id === user.id)?.role || null;
    }
    setComposerBusy(sending);
    await loadRoomContent({
      loadMessages: () => getMessages(room.id, profile.is_super_admin),
      loadAdminPanel: () => refreshGroupAdminPanel(version),
      isCurrent: () => version === roomVersion,
      onMessages: rows => rows.forEach(renderMessage),
      onError: ({ messageError, adminPanelError }) => {
        const errors = [];
        if (messageError) {
          errors.push(`聊天訊息載入失敗：${messageError.message || '請稍後重試。'}`);
        }
        if (adminPanelError) {
          errors.push(`群組管理面板載入失敗，聊天訊息仍可使用：${adminPanelError.message || '請稍後重試。'}`);
        }
        notice(errors.join(' '));
      }
    });
  } catch (error) {
    if (version === roomVersion) {
      notice(`無法載入群組成員與角色資訊：${error.message || '請稍後重試。'}`);
    }
  }
}

async function refreshRooms() {
  const [rooms, discoverable] = await Promise.all([
    listRooms(),
    profile.is_super_admin ? Promise.resolve([]) : listDiscoverableGroups()
  ]);
  const list = el('room-list');
  list.replaceChildren();
  for (const room of rooms) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${room.room_type === 'private' ? '🔒 ' : ''}${room.name}${room.status !== 'active' ? ` (${room.status})` : ''}`;
    button.dataset.id = room.id;
    button.addEventListener('click', () => enterRoom(room).catch(error => notice(error.message)));
    item.append(button);
    list.append(item);
  }
  if (!rooms.length) list.textContent = '尚無可存取聊天室。';
  const discoverList = el('discover-list');
  discoverList.replaceChildren();
  for (const room of discoverable) {
    const item = document.createElement('li');
    addText(item, room.name);
    addAction(item, '申請加入', async () => {
      const reason = askReason(`申請加入「${room.name}」的原因`);
      if (reason) await requestGroupMembership(room.id, reason);
    });
    discoverList.append(item);
  }
  if (!discoverable.length) discoverList.textContent = '目前沒有可申請加入的私人群組。';
  if (profile.is_super_admin) await refreshSuperAdminPanel();
  if (activeRoom && rooms.some(room => room.id === activeRoom.id)) {
    activeRoom = rooms.find(room => room.id === activeRoom.id);
    el('room-title').textContent = `${activeRoom.name}${activeRoom.status !== 'active' ? ` · ${activeRoom.status}` : ''}`;
    if (activeRoom.room_type === 'private') {
      const members = await listRoomMembers(activeRoom.id);
      activeRoomRole = members.find(member => member.user_id === user.id)?.role || null;
    }
    setComposerBusy(sending);
    await refreshGroupAdminPanel();
  } else if (activeRoom) {
    await reset();
  } else if (rooms.length && !activeRoom) {
    await enterRoom(rooms.find(room => room.status === 'active') || rooms[0]);
  }
}

async function reset() {
  ++roomVersion;
  await stopWatching(channel);
  channel = null;
  activeRoom = null;
  activeRoomRole = null;
  seen.clear();
  el('messages').replaceChildren();
  el('room-title').textContent = '選擇聊天室';
  setComposerBusy(sending);
  el('group-admin-panel').hidden = true;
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
  profile = await getMyProfile(id);
  if (profile.status !== 'approved') {
    await reset();
    showApproval();
    return;
  }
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
    notice(result.session ? '註冊成功，會員核准後即可使用聊天室。' : '請前往信箱驗證，驗證後等待最高管理員核准。');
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

el('group-request-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await requestPrivateGroup(el('group-request-name').value, el('group-request-reason').value);
    el('group-request-form').reset();
    notice('建群申請已送出，等待最高管理員審核。');
  } catch (error) {
    notice(error.message);
  }
});

el('create-group-form').addEventListener('submit', async event => {
  event.preventDefault();
  const adminIds = [...el('create-group-admins').selectedOptions].map(option => option.value);
  try {
    await createPrivateGroup(el('create-group-name').value, adminIds);
    el('create-group-form').reset();
    notice('私人群組已建立。');
    await refreshRooms();
  } catch (error) {
    notice(error.message);
  }
});

el('rename-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!activeRoom) return;
  try {
    await renameGroup(activeRoom.id, el('rename-name').value);
    notice('群組名稱已更新。');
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
el('image-dialog').addEventListener('close', () => el('image-preview').removeAttribute('src'));

el('message-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (sending || !user || !activeRoom || !canWriteActiveRoom()) return;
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
