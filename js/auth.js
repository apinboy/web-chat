import { db } from './supabase.js';
export async function signIn(email,password){const {error}=await db.auth.signInWithPassword({email,password});if(error)throw error;}
export async function signUp(email,password,nickname){const {data,error}=await db.auth.signUp({email,password,options:{data:{display_name:nickname}}});if(error)throw error;return data;}
export async function signOut(){const {error}=await db.auth.signOut();if(error)throw error;}
export async function getSession(){const {data,error}=await db.auth.getSession();if(error)throw error;return data.session;}
export function watchAuth(callback){return db.auth.onAuthStateChange((_event,session)=>{callback(session);}).data.subscription;}

export async function updatePassword(password) {
  const { data, error } = await db.auth.updateUser({ password });
  if (error) throw error;
  return data;
}
