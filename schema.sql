-- 此腳本設計供新專案首次建立使用。
create table if not exists public.rooms (
 id uuid primary key default gen_random_uuid(),
 name text not null check(char_length(trim(name)) between 1 and 50),
 created_by uuid not null references auth.users(id),
 created_at timestamptz not null default now()
);
create table if not exists public.messages (
 id uuid primary key default gen_random_uuid(),
 room_id uuid not null references public.rooms(id) on delete cascade,
 user_id uuid not null references auth.users(id),
 sender_name text not null check(char_length(sender_name) between 1 and 100),
 content text not null check(char_length(trim(content)) between 1 and 2000),
 created_at timestamptz not null default now()
);
create index if not exists messages_room_time_idx on public.messages(room_id,created_at desc);
alter table public.rooms enable row level security;
alter table public.messages enable row level security;
revoke all on public.rooms, public.messages from anon,authenticated;
grant select,insert on public.rooms,public.messages to authenticated;
create policy "signed in can view rooms" on public.rooms for select to authenticated using (true);
create policy "signed in can create rooms" on public.rooms for insert to authenticated with check ((select auth.uid()) = created_by);
create policy "signed in can view messages" on public.messages for select to authenticated using (true);
create policy "signed in can send messages" on public.messages for insert to authenticated with check ((select auth.uid()) = user_id);
-- 若 publication 尚未含此資料表，啟用新訊息即時同步
alter publication supabase_realtime add table public.messages;
