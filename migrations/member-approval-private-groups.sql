-- Add member approval and private groups without recreating existing rooms or messages.
begin;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  display_name text not null check (char_length(trim(display_name)) between 1 and 100),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'suspended')),
  role text not null default 'member' check (role in ('member', 'admin', 'super_admin')),
  created_at timestamptz not null default now()
);

alter table public.rooms
  add column if not exists is_private boolean not null default false;

create table if not exists public.room_members (
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create table if not exists public.room_join_requests (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id) on delete set null,
  unique (room_id, user_id)
);

create index if not exists room_members_user_idx on public.room_members(user_id, room_id);
create index if not exists room_join_requests_room_status_idx on public.room_join_requests(room_id, status);

-- Existing accounts remain usable; accounts created after this migration start pending.
insert into public.profiles (id, email, display_name, status, role)
select u.id, u.email,
     left(coalesce(nullif(trim(u.raw_user_meta_data->>'display_name'), ''), split_part(u.email, '@', 1), '使用者'), 100),
       'approved',
       case when u.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid then 'super_admin' else 'member' end
from auth.users u
on conflict (id) do nothing;

update public.profiles
set status = 'approved', role = 'super_admin'
where id = '1256920b-010c-4792-b75e-25662ae95355'::uuid;

-- Existing rooms are public. Their creator becomes the initial owner if private membership
-- was already configured before this migration was applied.
insert into public.room_members (room_id, user_id, role)
select id, created_by, 'owner'
from public.rooms
where is_private
on conflict (room_id, user_id) do nothing;

create or replace function public.handle_auth_user_profile()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  insert into public.profiles (id, email, display_name, status, role)
  values (
    new.id,
    new.email,
    left(coalesce(nullif(trim(new.raw_user_meta_data->>'display_name'), ''), split_part(new.email, '@', 1), '使用者'), 100),
    case when new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid then 'approved' else 'pending' end,
    case when new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid then 'super_admin' else 'member' end
  )
  on conflict (id) do update
    set email = excluded.email,
        display_name = excluded.display_name;
  return new;
end;
$$;

alter function public.handle_auth_user_profile() owner to postgres;
revoke all on function public.handle_auth_user_profile() from public, anon, authenticated;
drop trigger if exists on_auth_user_profile_created on auth.users;
create trigger on_auth_user_profile_created
after insert or update of email, raw_user_meta_data on auth.users
for each row execute function public.handle_auth_user_profile();

create or replace function public.chat_is_approved_member()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select auth.uid() is not null and exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.status = 'approved'
  );
$$;

create or replace function public.chat_is_admin()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select auth.uid() is not null and exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.status = 'approved' and p.role in ('admin', 'super_admin')
  );
$$;

create or replace function public.chat_is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select auth.uid() is not null and exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.status = 'approved' and p.role = 'super_admin'
  );
$$;

create or replace function public.chat_is_room_member(expected_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select auth.uid() is not null and exists (
    select 1 from public.room_members m
    where m.room_id = expected_room_id and m.user_id = auth.uid()
  );
$$;

create or replace function public.chat_is_room_manager(expected_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select public.chat_is_approved_member() and exists (
    select 1 from public.room_members m
    where m.room_id = expected_room_id and m.user_id = auth.uid() and m.role in ('owner', 'admin')
  );
$$;

create or replace function public.chat_can_access_room(expected_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select public.chat_is_approved_member() and exists (
    select 1 from public.rooms r
    where r.id = expected_room_id
      and (not r.is_private or public.chat_is_room_member(r.id))
  );
$$;

create or replace function public.create_private_room(p_name text)
returns public.rooms
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  created_room public.rooms;
begin
  if not public.chat_is_approved_member() then
    raise exception 'An approved membership is required.' using errcode = '42501';
  end if;
  if p_name is null or char_length(trim(p_name)) not between 1 and 50 then
    raise exception 'Room name must be between 1 and 50 characters.' using errcode = '22023';
  end if;

  insert into public.rooms (name, created_by, is_private)
  values (trim(p_name), auth.uid(), true)
  returning * into created_room;
  insert into public.room_members (room_id, user_id, role)
  values (created_room.id, auth.uid(), 'owner');
  return created_room;
end;
$$;

create or replace function public.request_room_join(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.chat_is_approved_member() then
    raise exception 'An approved membership is required.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.rooms r where r.id = p_room_id and r.is_private) then
    raise exception 'Private room was not found.' using errcode = 'P0002';
  end if;
  if public.chat_is_room_member(p_room_id) then
    raise exception 'You are already a member of this room.' using errcode = '23505';
  end if;

  insert into public.room_join_requests (room_id, user_id, status, created_at, reviewed_at, reviewed_by)
  values (p_room_id, auth.uid(), 'pending', now(), null, null)
  on conflict (room_id, user_id) do update
    set status = 'pending', created_at = now(), reviewed_at = null, reviewed_by = null;
end;
$$;

create or replace function public.review_room_join_request(p_request_id uuid, p_decision text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  join_request public.room_join_requests;
begin
  if p_decision not in ('approved', 'rejected') then
    raise exception 'Decision must be approved or rejected.' using errcode = '22023';
  end if;
  select * into join_request from public.room_join_requests where id = p_request_id for update;
  if not found or not public.chat_is_room_manager(join_request.room_id) then
    raise exception 'Room manager permission is required.' using errcode = '42501';
  end if;
  if join_request.status <> 'pending' then
    raise exception 'Join request is no longer pending.' using errcode = '22023';
  end if;

  update public.room_join_requests
  set status = p_decision, reviewed_at = now(), reviewed_by = auth.uid()
  where id = p_request_id;
  if p_decision = 'approved' then
    insert into public.room_members (room_id, user_id, role)
    values (join_request.room_id, join_request.user_id, 'member')
    on conflict (room_id, user_id) do nothing;
  end if;
end;
$$;

create or replace function public.remove_room_member(p_room_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.chat_is_room_manager(p_room_id) or p_user_id = auth.uid() then
    raise exception 'Room manager permission is required.' using errcode = '42501';
  end if;
  delete from public.room_members
  where room_id = p_room_id and user_id = p_user_id and role <> 'owner';
  if not found then
    raise exception 'Member was not found or is the room owner.' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.set_room_member_role(p_room_id uuid, p_user_id uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.chat_is_approved_member() or not exists (
    select 1 from public.room_members m
    where m.room_id = p_room_id and m.user_id = auth.uid() and m.role = 'owner'
  ) then
    raise exception 'Room owner permission is required.' using errcode = '42501';
  end if;
  if p_role not in ('admin', 'member') then
    raise exception 'Invalid room member role.' using errcode = '22023';
  end if;
  update public.room_members set role = p_role
  where room_id = p_room_id and user_id = p_user_id and role <> 'owner';
  if not found then
    raise exception 'Member was not found or is the room owner.' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.leave_private_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  delete from public.room_members
  where room_id = p_room_id and user_id = auth.uid() and role <> 'owner';
  if not found then
    raise exception 'Room owner cannot leave; delete the room or assign another owner.' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.rename_private_room(p_room_id uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.chat_is_room_manager(p_room_id) then
    raise exception 'Room manager permission is required.' using errcode = '42501';
  end if;
  if p_name is null or char_length(trim(p_name)) not between 1 and 50 then
    raise exception 'Room name must be between 1 and 50 characters.' using errcode = '22023';
  end if;
  update public.rooms set name = trim(p_name) where id = p_room_id and is_private;
  if not found then
    raise exception 'Private room was not found.' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.delete_private_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.chat_is_room_manager(p_room_id) then
    raise exception 'Room manager permission is required.' using errcode = '42501';
  end if;
  delete from public.rooms where id = p_room_id and is_private;
  if not found then
    raise exception 'Private room was not found.' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.set_member_status(p_user_id uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  target_role text;
begin
  if not public.chat_is_admin() then
    raise exception 'Administrator permission is required.' using errcode = '42501';
  end if;
  if p_status not in ('approved', 'rejected', 'suspended') then
    raise exception 'Invalid membership status.' using errcode = '22023';
  end if;
  select role into target_role from public.profiles where id = p_user_id for update;
  if not found then
    raise exception 'Member was not found.' using errcode = 'P0002';
  end if;
  if target_role = 'super_admin' and (not public.chat_is_super_admin() or p_status <> 'approved') then
    raise exception 'The super administrator cannot be changed by this action.' using errcode = '42501';
  end if;
  update public.profiles set status = p_status where id = p_user_id;
end;
$$;

create or replace function public.set_member_role(p_user_id uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.chat_is_super_admin() then
    raise exception 'Super administrator permission is required.' using errcode = '42501';
  end if;
  if p_role not in ('member', 'admin', 'super_admin')
     or (p_role = 'super_admin' and p_user_id <> '1256920b-010c-4792-b75e-25662ae95355'::uuid)
     or (p_user_id = '1256920b-010c-4792-b75e-25662ae95355'::uuid and p_role <> 'super_admin') then
    raise exception 'Invalid or protected member role.' using errcode = '42501';
  end if;
  update public.profiles set role = p_role where id = p_user_id and status <> 'pending';
  if not found then
    raise exception 'Approved or reviewed member was not found.' using errcode = 'P0002';
  end if;
end;
$$;

-- SECURITY DEFINER helpers are private booleans / narrowly-scoped mutations only.
do $$
declare
  function_signature text;
begin
  foreach function_signature in array array[
    'public.chat_is_approved_member()',
    'public.chat_is_admin()',
    'public.chat_is_super_admin()',
    'public.chat_is_room_member(uuid)',
    'public.chat_is_room_manager(uuid)',
    'public.chat_can_access_room(uuid)',
    'public.create_private_room(text)',
    'public.request_room_join(uuid)',
    'public.review_room_join_request(uuid,text)',
    'public.remove_room_member(uuid,uuid)',
    'public.set_room_member_role(uuid,uuid,text)',
    'public.leave_private_room(uuid)',
    'public.rename_private_room(uuid,text)',
    'public.delete_private_room(uuid)',
    'public.set_member_status(uuid,text)',
    'public.set_member_role(uuid,text)'
  ] loop
    execute format('alter function %s owner to postgres', function_signature);
    execute format('revoke all on function %s from public, anon', function_signature);
    execute format('grant execute on function %s to authenticated', function_signature);
  end loop;
end;
$$;

alter table public.profiles enable row level security;
alter table public.rooms enable row level security;
alter table public.messages enable row level security;
alter table public.room_members enable row level security;
alter table public.room_join_requests enable row level security;

-- Remove any older room/message policies so permissive policies cannot bypass the new checks.
do $$
declare
  old_policy record;
begin
  for old_policy in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in ('profiles', 'rooms', 'messages', 'room_members', 'room_join_requests')
  loop
    execute format('drop policy %I on %I.%I', old_policy.policyname, old_policy.schemaname, old_policy.tablename);
  end loop;
end;
$$;

revoke all on public.profiles, public.rooms, public.messages,
  public.room_members, public.room_join_requests from anon, authenticated;
grant select on public.profiles, public.rooms, public.room_members, public.room_join_requests to authenticated;
grant select, insert on public.messages to authenticated;
grant insert on public.rooms to authenticated;

create policy "members can read own profile; admins can read all"
on public.profiles for select to authenticated
using (id = (select auth.uid()) or public.chat_is_admin());

create policy "approved members can browse room directory"
on public.rooms for select to authenticated
using (public.chat_is_approved_member());

create policy "approved members can create public rooms"
on public.rooms for insert to authenticated
with check (
  (select auth.uid()) = created_by
  and is_private = false
  and public.chat_is_approved_member()
);

create policy "approved members can read accessible messages"
on public.messages for select to authenticated
using (public.chat_can_access_room(room_id));

create policy "approved members can send to accessible rooms"
on public.messages for insert to authenticated
with check (
  (select auth.uid()) = user_id
  and public.chat_can_access_room(room_id)
  and (
    attachment_path is null
    or public.chat_attachment_is_owned(attachment_path, room_id, attachment_mime)
  )
);

create policy "members can read room rosters"
on public.room_members for select to authenticated
using (
  public.chat_is_approved_member()
  and public.chat_is_room_member(room_id)
);

create policy "requesters and room managers can read join requests"
on public.room_join_requests for select to authenticated
using (
  user_id = (select auth.uid())
  or (public.chat_is_approved_member() and public.chat_is_room_manager(room_id))
);

-- Keep attachment checks outside cross-table RLS evaluation to avoid policy recursion.
create or replace function public.chat_attachment_is_owned(
  object_name text, expected_room_id uuid, expected_mime text
)
returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage, auth
as $$
  select public.chat_can_access_room(expected_room_id)
    and exists (
      select 1 from storage.objects object
      where object.bucket_id = 'chat-attachments'
        and object.name = object_name
        and object.user_metadata->>'uploader_id' = auth.uid()::text
        and object.user_metadata->>'room_id' = expected_room_id::text
        and object.metadata->>'mimetype' = expected_mime
    );
$$;

create or replace function public.chat_attachment_is_readable(object_name text)
returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage, auth
as $$
  select auth.uid() is not null
    and (
      exists (
      select 1
      from public.messages message
      join public.rooms room on room.id = message.room_id
      where message.attachment_path = object_name
        and public.chat_can_access_room(room.id)
      )
      or exists (
        select 1
        from storage.objects object
        join public.rooms room on room.id::text = object.user_metadata->>'room_id'
        where object.bucket_id = 'chat-attachments'
          and object.name = object_name
          and object.user_metadata->>'uploader_id' = auth.uid()::text
          and public.chat_can_access_room(room.id)
      )
    );
$$;

create or replace function public.chat_attachment_is_referenced(object_name text)
returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage, auth
as $$
  select auth.uid() is not null
    and exists (
      select 1 from storage.objects object
      where object.bucket_id = 'chat-attachments'
        and object.name = object_name
        and object.user_metadata->>'uploader_id' = auth.uid()::text
    )
    and exists (
      select 1 from public.messages message
      where message.attachment_path = object_name
    );
$$;

do $$
declare
  function_signature text;
begin
  foreach function_signature in array array[
    'public.chat_attachment_is_owned(text,uuid,text)',
    'public.chat_attachment_is_readable(text)',
    'public.chat_attachment_is_referenced(text)'
  ] loop
    execute format('alter function %s owner to postgres', function_signature);
    execute format('revoke all on function %s from public, anon', function_signature);
    execute format('grant execute on function %s to authenticated', function_signature);
  end loop;
end;
$$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-attachments', 'chat-attachments', false, 10485760,
  array[
    'image/jpeg','image/png','image/webp','application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/zip'
  ]
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "authenticated can read own or messaged attachments" on storage.objects;
create policy "authenticated can read own or messaged attachments"
on storage.objects for select to authenticated
using (bucket_id = 'chat-attachments' and public.chat_attachment_is_readable(name));

drop policy if exists "users can clean up own chat attachments" on storage.objects;
create policy "users can clean up own chat attachments"
on storage.objects for delete to authenticated
using (
  bucket_id = 'chat-attachments'
  and user_metadata->>'uploader_id' = (select auth.uid()::text)
  and not public.chat_attachment_is_referenced(name)
);

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table public.messages;
  end if;
end;
$$;

commit;
