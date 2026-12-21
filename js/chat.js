import { db } from './supabase.js';
export async function getMessages(roomId){const {data,error}=await db.from('messages').select('id,room_id,user_id,sender_name,content,created_at').eq('room_id',roomId).order('created_at',{ascending:false}).limit(100);if(error)throw error;return data.reverse();}
export async function sendMessage(roomId,user,content){const sender_name=user.user_metadata?.display_name||user.email?.split('@')[0]||'使用者';const {error}=await db.from('messages').insert({room_id:roomId,user_id:user.id,sender_name,content:content.trim()});if(error)throw error;}
export function watchMessages(roomId,onInsert){return db.channel(`messages-${roomId}`).on('postgres_changes',{event:'INSERT',schema:'public',table:'messages',filter:`room_id=eq.${roomId}`},payload=>onInsert(payload.new)).subscribe();}
export async function stopWatching(channel){if(channel)await db.removeChannel(channel);}
