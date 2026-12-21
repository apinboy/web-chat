import { db } from './supabase.js';
export async function listRooms(){const {data,error}=await db.from('rooms').select('id,name,created_at').order('created_at',{ascending:true});if(error)throw error;return data;}
export async function createRoom(name,userId){const {data,error}=await db.from('rooms').insert({name:name.trim(),created_by:userId}).select('id,name,created_at').single();if(error)throw error;return data;}
