import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
// 在 Supabase Dashboard > Project Settings > API 取得下列兩個值。
// 請勿在前端放入 service_role 或 secret key。
const URL = 'https://nloedifnbteinmzedwqi.supabase.co';

const PUBLISHABLE_KEY = 'sb_publishable_8pUS4w21vHsHO2mP03yWtA_51Kg0YUd';

if (URL.startsWith('YOUR_') || PUBLISHABLE_KEY.startsWith('YOUR_')) {
  document.addEventListener('DOMContentLoaded', () => {
    const el = document.querySelector('#notice');
    if (el) el.textContent = '請先修改 js/supabase.js 中的 Supabase URL 與 publishable key。';
  });
}
export const db = createClient(URL.startsWith('YOUR_') ? 'https://placeholder.supabase.co' : URL, PUBLISHABLE_KEY.startsWith('YOUR_') ? 'placeholder-key' : PUBLISHABLE_KEY);

