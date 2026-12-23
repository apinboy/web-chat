import { db } from './supabase.js';

async function runRpc(name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
}

export async function getProfile() {
  const { data, error } = await db.from('profiles')
    .select('id,email,display_name,status,role')
    .single();
  if (error) throw error;
  return data;
}

export async function listRooms() {
  const { data, error } = await db.from('rooms')
    .select('id,name,is_private,created_by,created_at')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function createRoom(name, userId, isPrivate) {
  if (isPrivate) return runRpc('create_private_room', { p_name: name.trim() });
  const { data, error } = await db.from('rooms')
    .insert({ name: name.trim(), created_by: userId, is_private: false })
    .select('id,name,is_private,created_by,created_at')
    .single();
  if (error) throw error;
  return data;
}

export async function getMyRoomMemberships(userId) {
  const { data, error } = await db.from('room_members')
    .select('room_id,user_id,role')
    .eq('user_id', userId);
  if (error) throw error;
  return data;
}

export async function getMyJoinRequests(userId) {
  const { data, error } = await db.from('room_join_requests')
    .select('id,room_id,status')
    .eq('user_id', userId);
  if (error) throw error;
  return data;
}

export async function requestRoomJoin(roomId) {
  await runRpc('request_room_join', { p_room_id: roomId });
}

export async function getRoomMembers(roomId) {
  const { data, error } = await db.from('room_members')
    .select('user_id,role')
    .eq('room_id', roomId)
    .order('joined_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function getRoomJoinRequests(roomId) {
  const { data, error } = await db.from('room_join_requests')
    .select('id,user_id,created_at')
    .eq('room_id', roomId)
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

export async function reviewRoomJoinRequest(requestId, decision) {
  await runRpc('review_room_join_request', { p_request_id: requestId, p_decision: decision });
}

export async function removeRoomMember(roomId, userId) {
  await runRpc('remove_room_member', { p_room_id: roomId, p_user_id: userId });
}

export async function setRoomMemberRole(roomId, userId, role) {
  await runRpc('set_room_member_role', { p_room_id: roomId, p_user_id: userId, p_role: role });
}

export async function leaveRoom(roomId) {
  await runRpc('leave_private_room', { p_room_id: roomId });
}

export async function renameRoom(roomId, name) {
  await runRpc('rename_private_room', { p_room_id: roomId, p_name: name.trim() });
}

export async function deleteRoom(roomId) {
  await runRpc('delete_private_room', { p_room_id: roomId });
}

export async function listMembers() {
  const { data, error } = await db.from('profiles')
    .select('id,email,display_name,status,role,created_at')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

export async function setMemberStatus(userId, status) {
  await runRpc('set_member_status', { p_user_id: userId, p_status: status });
}

export async function setMemberRole(userId, role) {
  await runRpc('set_member_role', { p_user_id: userId, p_role: role });
}
