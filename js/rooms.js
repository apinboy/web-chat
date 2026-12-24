import { db } from './supabase.js';

async function rpc(name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
}

export async function getMyProfile(userId) {
  const { data, error } = await db.from('member_profiles')
    .select('user_id,email,display_name,status,is_super_admin')
    .eq('user_id', userId)
    .single();
  if (error) throw error;
  return data;
}

export async function updateMyDisplayName(name) {
  return rpc('update_my_display_name', {
    new_name: name.trim()
  });
}

export async function listRooms() {
  const { data, error } = await db.from('rooms')
    .select('id,name,created_at,room_type,status,legal_hold')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function listDiscoverableGroups() {
  return rpc('list_discoverable_private_groups');
}

export async function requestPrivateGroup(name, reason) {
  return rpc('request_private_group', { group_name: name.trim(), request_reason: reason.trim() });
}

export async function requestGroupMembership(roomId, reason) {
  return rpc('request_group_membership', { target_room: roomId, request_reason: reason.trim() });
}

export async function createPrivateGroup(name, adminIds, requestId = null) {
  return rpc('superadmin_create_private_group', {
    group_name: name.trim(),
    admin_ids: adminIds,
    source_request: requestId
  });
}

export async function setMemberStatus(userId, status, reason) {
  return rpc('superadmin_set_member_status', {
    target_user: userId,
    new_status: status,
    decision_reason: reason.trim()
  });
}

export async function rejectGroupRequest(requestId, reason) {
  return rpc('superadmin_reject_group_request', {
    request_id: requestId,
    decision_reason: reason.trim()
  });
}

export async function reviewJoinRequest(requestId, approve) {
  return rpc('room_admin_review_join_request', { request_id: requestId, approve });
}

export async function removeGroupMember(roomId, userId) {
  return rpc('room_admin_remove_member', { target_room: roomId, target_user: userId });
}

export async function renameGroup(roomId, name) {
  return rpc('room_admin_rename_group', { target_room: roomId, new_name: name.trim() });
}

export async function setGroupState(roomId, state, reason) {
  return rpc('superadmin_set_group_state', {
    target_room: roomId,
    new_state: state,
    action_reason: reason.trim()
  });
}

export async function setLegalHold(roomId, enabled, reason) {
  return rpc('superadmin_set_legal_hold', {
    target_room: roomId,
    enable_hold: enabled,
    action_reason: reason.trim()
  });
}

export async function permanentlyDeleteGroup(roomId, reason) {
  const { data, error } = await db.functions.invoke('permanently-delete-group', {
    body: { room_id: roomId, reason: reason.trim() }
  });
  if (error) throw error;
  if (!data?.deleted) throw new Error('永久刪除未完成。');
}

export async function listMembers() {
  const { data, error } = await db.from('member_profiles')
    .select('user_id,email,display_name,status')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

export async function listApprovedProfiles() {
  const { data, error } = await db.from('member_profiles')
    .select('user_id,email,display_name')
    .eq('status', 'approved')
    .order('display_name');
  if (error) throw error;
  return data;
}

export async function listPrivateGroupRequests() {
  const { data, error } = await db.from('private_group_requests')
    .select('id,requested_by,name,reason,created_at')
    .eq('status', 'pending')
    .order('created_at');
  if (error) throw error;
  return data;
}

export async function listJoinRequests(roomId) {
  const { data, error } = await db.from('group_join_requests')
    .select('id,user_id,reason,created_at')
    .eq('room_id', roomId)
    .eq('status', 'pending')
    .order('created_at');
  if (error) throw error;
  return data;
}

export async function listRoomMembers(roomId) {
  const { data, error } = await db.from('room_members')
    .select('user_id,role,joined_at')
    .eq('room_id', roomId)
    .order('joined_at');
  if (error) throw error;
  return data;
}

export async function listRoomAudit(roomId) {
  const entries = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.from('group_audit_logs')
      .select('id,action,reason,details,created_at,actor_id')
      .eq('room_id', roomId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    entries.push(...data);
    if (data.length < pageSize) return entries;
  }
}

export async function listProfiles(userIds) {
  if (!userIds.length) return [];
  const { data, error } = await db.from('member_profiles')
    .select('user_id,email,display_name,status')
    .in('user_id', userIds);
  if (error) throw error;
  return data;
}

export async function listMemberAudit() {
  const { data, error } = await db.from('member_audit_logs')
    .select('user_id,actor_id,old_status,new_status,reason,created_at')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;
  return data;
}
