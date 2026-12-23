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
 content text not null,
 created_at timestamptz not null default now(),
 attachment_path text,
 attachment_name text,
 attachment_mime text,
 attachment_size bigint,
 constraint messages_content_check check (
   char_length(trim(content)) <= 2000 and
   (char_length(trim(content)) > 0 or attachment_path is not null)
 ),
 constraint messages_attachment_metadata_check check (
   (attachment_path is null and attachment_name is null and attachment_mime is null and attachment_size is null) or
   (attachment_path is not null and
    attachment_name is not null and char_length(trim(attachment_name)) between 1 and 255 and
    attachment_mime is not null and
    attachment_mime in (
      'image/jpeg','image/png','image/webp','application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/zip'
    ) and
    attachment_size is not null and attachment_size between 1 and 10485760 and
    attachment_path ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](jpg|jpeg|png|webp|pdf|docx|xlsx|zip)$' and
    (
      (attachment_path ~* '[.]jpe?g$' and attachment_mime = 'image/jpeg') or
      (attachment_path ~* '[.]png$' and attachment_mime = 'image/png') or
      (attachment_path ~* '[.]webp$' and attachment_mime = 'image/webp') or
      (attachment_path ~* '[.]pdf$' and attachment_mime = 'application/pdf') or
      (attachment_path ~* '[.]docx$' and attachment_mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') or
      (attachment_path ~* '[.]xlsx$' and attachment_mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') or
      (attachment_path ~* '[.]zip$' and attachment_mime = 'application/zip')
    )
   )
 )
);
create index if not exists messages_room_time_idx on public.messages(room_id,created_at desc);
alter table public.rooms enable row level security;
alter table public.messages enable row level security;
revoke all on public.rooms, public.messages from anon,authenticated;
grant select,insert on public.rooms,public.messages to authenticated;
create policy "signed in can view rooms" on public.rooms for select to authenticated using (true);
create policy "signed in can create rooms" on public.rooms for insert to authenticated with check ((select auth.uid()) = created_by);
create policy "signed in can view messages" on public.messages for select to authenticated using (true);

create or replace function public.chat_attachment_is_owned(
 object_name text, expected_room_id uuid, expected_mime text
) returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage
as $$
  select auth.uid() is not null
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
set search_path = pg_catalog, public, storage
as $$
  select auth.uid() is not null
    and (
      exists (
        select 1 from storage.objects object
        where object.bucket_id = 'chat-attachments'
          and object.name = object_name
          and object.user_metadata->>'uploader_id' = auth.uid()::text
      )
      or exists (
        select 1 from public.messages message
        where message.attachment_path = object_name
      )
    );
$$;

create or replace function public.chat_attachment_is_referenced(object_name text)
returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage
as $$
  select exists (
    select 1 from public.messages message
    where message.attachment_path = object_name
  );
$$;

revoke all on function public.chat_attachment_is_owned(text, uuid, text) from public, anon;
revoke all on function public.chat_attachment_is_readable(text) from public, anon;
revoke all on function public.chat_attachment_is_referenced(text) from public, anon;
grant execute on function public.chat_attachment_is_owned(text, uuid, text) to authenticated;
grant execute on function public.chat_attachment_is_readable(text) to authenticated;
grant execute on function public.chat_attachment_is_referenced(text) to authenticated;
alter function public.chat_attachment_is_owned(text, uuid, text) owner to postgres;
alter function public.chat_attachment_is_readable(text) owner to postgres;
alter function public.chat_attachment_is_referenced(text) owner to postgres;

create policy "signed in can send messages" on public.messages for insert to authenticated with check (
 (select auth.uid()) = user_id and
 (attachment_path is null or (
   public.chat_attachment_is_owned(attachment_path, room_id, attachment_mime)
 ))
);
-- 若 publication 尚未含此資料表，啟用新訊息即時同步
alter publication supabase_realtime add table public.messages;

-- 私有附件儲存；短效 Signed URL 僅由已登入使用者建立。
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

create policy "authenticated can read own or messaged attachments" on storage.objects
for select to authenticated using (
 bucket_id = 'chat-attachments'
 and public.chat_attachment_is_readable(name)
);
create policy "users can clean up own chat attachments" on storage.objects
for delete to authenticated using (
 bucket_id = 'chat-attachments'
 and user_metadata->>'uploader_id' = (select auth.uid()::text)
 and not public.chat_attachment_is_referenced(name)
);
-- Add managed private groups while preserving existing public rooms and messages.
alter table public.rooms
  add column if not exists room_type text not null default 'public'
    check (room_type in ('public', 'private')),
  add column if not exists status text not null default 'active'
    check (status in ('active', 'locked', 'deleted', 'purging')),
  add column if not exists locked_at timestamptz,
  add column if not exists locked_by uuid,
  add column if not exists lock_reason text,
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid,
  add column if not exists delete_reason text,
  add column if not exists legal_hold boolean not null default false,
  add column if not exists legal_hold_reason text;

create table if not exists public.member_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  display_name text not null,
  status text not null check (status in ('pending', 'approved', 'rejected', 'suspended')),
  is_super_admin boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.member_profiles (user_id, email, display_name, status, is_super_admin)
select id, coalesce(email, ''), coalesce(raw_user_meta_data->>'display_name', split_part(coalesce(email, ''), '@', 1)),
  'approved',
  id = '1256920b-010c-4792-b75e-25662ae95355'::uuid
    and lower(coalesce(email, '')) = 'apinboy@gmail.com'
from auth.users
on conflict (user_id) do update set
  email = excluded.email,
  display_name = excluded.display_name,
  is_super_admin = excluded.is_super_admin;

create or replace function public.chat_sync_member_profile()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  insert into public.member_profiles (user_id, email, display_name, status, is_super_admin)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data->>'display_name', split_part(coalesce(new.email, ''), '@', 1)),
    case when tg_op = 'INSERT' then
      case when new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid
                 and lower(coalesce(new.email, '')) = 'apinboy@gmail.com'
           then 'approved' else 'pending' end
      else 'pending' end,
    new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid
      and lower(coalesce(new.email, '')) = 'apinboy@gmail.com'
  )
  on conflict (user_id) do update set
    email = excluded.email,
    display_name = excluded.display_name,
    is_super_admin = excluded.is_super_admin,
    updated_at = now();
  return new;
end;
$$;

drop trigger if exists chat_sync_member_profile on auth.users;
create trigger chat_sync_member_profile
after insert or update of email, raw_user_meta_data on auth.users
for each row execute function public.chat_sync_member_profile();

create table if not exists public.room_members (
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('member', 'admin')),
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create table if not exists public.private_group_requests (
  id uuid primary key default gen_random_uuid(),
  requested_by uuid not null references auth.users(id),
  name text not null check (char_length(trim(name)) between 1 and 50),
  reason text not null check (char_length(trim(reason)) between 1 and 1000),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  room_id uuid references public.rooms(id) on delete set null,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  created_at timestamptz not null default now()
);

create table if not exists public.group_join_requests (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  reason text not null check (char_length(trim(reason)) between 1 and 1000),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists group_join_requests_pending_unique_idx
  on public.group_join_requests (room_id, user_id) where status = 'pending';

create table if not exists public.group_audit_logs (
  id bigint generated always as identity primary key,
  room_id uuid not null,
  room_name text not null,
  actor_id uuid,
  action text not null,
  reason text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create table if not exists public.member_audit_logs (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  actor_id uuid not null,
  old_status text not null,
  new_status text not null,
  reason text not null,
  created_at timestamptz not null default now()
);
create index if not exists group_audit_logs_room_time_idx
  on public.group_audit_logs (room_id, created_at desc);
create index if not exists member_audit_logs_user_time_idx
  on public.member_audit_logs (user_id, created_at desc);
create index if not exists group_join_requests_room_status_idx
  on public.group_join_requests (room_id, status, created_at);
create index if not exists member_profiles_status_idx on public.member_profiles (status);
create index if not exists room_members_user_room_idx on public.room_members (user_id, room_id);

create table if not exists public.group_permanent_delete_jobs (
  room_id uuid primary key,
  object_paths text[] not null,
  started_by uuid not null,
  status text not null check (status in ('pending', 'failed', 'cleaned')),
  last_error text,
  updated_at timestamptz not null default now()
);
create table if not exists public.group_attachment_uploads (
  object_id uuid primary key,
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists group_attachment_uploads_room_time_idx
  on public.group_attachment_uploads (room_id, created_at);
alter table public.group_attachment_uploads enable row level security;
revoke all on public.group_attachment_uploads from anon, authenticated;
alter table public.group_permanent_delete_jobs
  drop constraint if exists group_permanent_delete_jobs_status_check;
alter table public.group_permanent_delete_jobs
  add constraint group_permanent_delete_jobs_status_check
  check (status in ('pending', 'failed', 'cleaned'));

create or replace function public.chat_is_super_admin()
returns boolean language sql stable security definer
set search_path = pg_catalog, public, auth
as $$
  select auth.uid() = '1256920b-010c-4792-b75e-25662ae95355'::uuid
    and exists (
      select 1 from auth.users u
      join public.member_profiles p on p.user_id = u.id
      where u.id = auth.uid()
        and lower(u.email) = 'apinboy@gmail.com'
        and p.status = 'approved'
        and p.is_super_admin
    );
$$;

create or replace function public.chat_is_approved()
returns boolean language sql stable security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.member_profiles p
    where p.user_id = auth.uid() and p.status = 'approved'
  );
$$;

create or replace function public.chat_is_room_admin(target_room uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, public
as $$
  select auth.uid() is not null and public.chat_is_approved() and exists (
    select 1 from public.room_members m
    where m.room_id = target_room and m.user_id = auth.uid() and m.role = 'admin'
  );
$$;

create or replace function public.chat_can_read_room(target_room uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, public
as $$
  select auth.uid() is not null
    and exists (
      select 1 from public.rooms r
      where r.id = target_room
        and (
          public.chat_is_super_admin()
          or (
            r.status = 'active'
            and public.chat_is_approved()
            and (
              r.room_type = 'public'
              or exists (
                select 1 from public.room_members m
                where m.room_id = r.id and m.user_id = auth.uid()
              )
            )
          )
        )
    );
$$;

create or replace function public.chat_can_write_room(target_room uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, public
as $$
  select auth.uid() is not null and public.chat_is_approved()
    and exists (
      select 1 from public.rooms r
      where r.id = target_room and r.status = 'active'
        and (
          r.room_type = 'public'
          or exists (
            select 1 from public.room_members m
            where m.room_id = r.id and m.user_id = auth.uid()
          )
        )
    );
$$;

create or replace function public.chat_lock_active_room_for_message()
returns trigger language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare room_state text;
begin
  select status into room_state from public.rooms where id = new.room_id for key share;
  if not found or room_state <> 'active' or not public.chat_can_write_room(new.room_id) then
    raise exception 'The group does not accept messages.';
  end if;
  return new;
end;
$$;

revoke all on function public.chat_lock_active_room_for_message() from public, anon, authenticated;
alter function public.chat_lock_active_room_for_message() owner to postgres;
drop trigger if exists chat_lock_active_room_for_message on public.messages;
create trigger chat_lock_active_room_for_message
before insert on public.messages
for each row execute function public.chat_lock_active_room_for_message();

create or replace function public.reserve_chat_attachment_upload(target_room uuid, target_object_id uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare room_state text;
begin
  if auth.uid() is null then raise exception 'Authentication is required.'; end if;
  select status into room_state from public.rooms where id = target_room for update;
  if not found or room_state <> 'active' or not public.chat_can_write_room(target_room) then
    raise exception 'The group does not accept uploads.';
  end if;
  insert into public.group_attachment_uploads (object_id, room_id, user_id)
    values (target_object_id, target_room, auth.uid());
end;
$$;

create or replace function public.release_chat_attachment_upload(target_object_id uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() <> 'service_role' then raise exception 'Trusted service role is required.'; end if;
  delete from public.group_attachment_uploads where group_attachment_uploads.object_id = target_object_id;
end;
$$;

revoke all on function public.chat_is_super_admin() from public, anon;
revoke all on function public.chat_is_approved() from public, anon;
revoke all on function public.chat_is_room_admin(uuid) from public, anon;
revoke all on function public.chat_can_read_room(uuid) from public, anon;
revoke all on function public.chat_can_write_room(uuid) from public, anon;
grant execute on function public.chat_is_super_admin() to authenticated, service_role;
grant execute on function public.chat_is_approved() to authenticated, service_role;
grant execute on function public.chat_is_room_admin(uuid) to authenticated, service_role;
grant execute on function public.chat_can_read_room(uuid) to authenticated, service_role;
grant execute on function public.chat_can_write_room(uuid) to authenticated, service_role;
alter function public.chat_is_super_admin() owner to postgres;
alter function public.chat_is_approved() owner to postgres;
alter function public.chat_is_room_admin(uuid) owner to postgres;
alter function public.chat_can_read_room(uuid) owner to postgres;
alter function public.chat_can_write_room(uuid) owner to postgres;
revoke all on function public.reserve_chat_attachment_upload(uuid, uuid) from public, anon;
revoke all on function public.release_chat_attachment_upload(uuid) from public, anon, authenticated;
grant execute on function public.reserve_chat_attachment_upload(uuid, uuid) to authenticated;
grant execute on function public.release_chat_attachment_upload(uuid) to service_role;
alter function public.reserve_chat_attachment_upload(uuid, uuid) owner to postgres;
alter function public.release_chat_attachment_upload(uuid) owner to postgres;

alter table public.member_profiles enable row level security;
alter table public.room_members enable row level security;
alter table public.private_group_requests enable row level security;
alter table public.group_join_requests enable row level security;
alter table public.group_audit_logs enable row level security;
alter table public.member_audit_logs enable row level security;
alter table public.group_permanent_delete_jobs enable row level security;

revoke all on public.member_profiles, public.room_members, public.private_group_requests,
  public.group_join_requests, public.group_audit_logs, public.group_permanent_delete_jobs
  from anon, authenticated;
revoke all on public.member_audit_logs from anon, authenticated;
grant select on public.member_profiles, public.room_members, public.private_group_requests,
  public.group_join_requests, public.group_audit_logs, public.member_audit_logs to authenticated;
drop policy if exists "signed in can view rooms" on public.rooms;
drop policy if exists "signed in can create rooms" on public.rooms;
drop policy if exists "approved users can view accessible rooms" on public.rooms;
create policy "approved users can view accessible rooms" on public.rooms
for select to authenticated using (public.chat_can_read_room(id));
revoke insert, update, delete on public.rooms from authenticated;

drop policy if exists "signed in can view messages" on public.messages;
drop policy if exists "signed in can send messages" on public.messages;
create policy "users can view accessible room messages" on public.messages
for select to authenticated using (public.chat_can_read_room(room_id));
create policy "approved members can send to active rooms" on public.messages
for insert to authenticated with check (
  (select auth.uid()) = user_id
  and public.chat_can_write_room(room_id)
  and (attachment_path is null or public.chat_attachment_is_owned(attachment_path, room_id, attachment_mime))
);
revoke update, delete on public.messages from authenticated;

create policy "users can view their profile" on public.member_profiles
for select to authenticated using (
  user_id = (select auth.uid())
  or public.chat_is_super_admin()
  or exists (
    select 1 from public.room_members m
    where m.user_id = member_profiles.user_id and public.chat_is_room_admin(m.room_id)
  )
  or exists (
    select 1 from public.group_join_requests j
    where j.user_id = member_profiles.user_id and j.status = 'pending'
      and public.chat_is_room_admin(j.room_id)
  )
);
create policy "users can view accessible room members" on public.room_members
for select to authenticated using (
  user_id = (select auth.uid())
  or public.chat_is_super_admin()
  or public.chat_is_room_admin(room_id)
);
create policy "requesters and super admins can view group requests" on public.private_group_requests
for select to authenticated using (requested_by = (select auth.uid()) or public.chat_is_super_admin());
create policy "requesters and managers can view join requests" on public.group_join_requests
for select to authenticated using (
  user_id = (select auth.uid())
  or public.chat_is_super_admin()
  or public.chat_is_room_admin(room_id)
);
create policy "room managers and super admins can view audit logs" on public.group_audit_logs
for select to authenticated using (public.chat_is_super_admin() or public.chat_is_room_admin(room_id));
create policy "super admins can view member audit logs" on public.member_audit_logs
for select to authenticated using (public.chat_is_super_admin());

create or replace function public.list_discoverable_private_groups()
returns table (id uuid, name text)
language sql stable security definer
set search_path = pg_catalog, public
as $$
  select r.id, r.name from public.rooms r
  where r.room_type = 'private' and r.status = 'active'
    and public.chat_is_approved()
    and not exists (
      select 1 from public.room_members m
      where m.room_id = r.id and m.user_id = auth.uid()
    )
  order by r.name;
$$;
revoke all on function public.list_discoverable_private_groups() from public, anon;
grant execute on function public.list_discoverable_private_groups() to authenticated;
alter function public.list_discoverable_private_groups() owner to postgres;

create or replace function public.request_private_group(group_name text, request_reason text)
returns uuid language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare request_id uuid;
begin
  if not public.chat_is_approved() then raise exception 'Approved membership is required.'; end if;
  if char_length(trim(group_name)) not between 1 and 50
    or char_length(trim(request_reason)) not between 1 and 1000 then
    raise exception 'A valid group name and application reason are required.';
  end if;
  insert into public.private_group_requests (requested_by, name, reason)
  values (auth.uid(), trim(group_name), trim(request_reason))
  returning id into request_id;
  return request_id;
end;
$$;

create or replace function public.request_group_membership(target_room uuid, request_reason text)
returns uuid language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare request_id uuid;
begin
  if not public.chat_is_approved() then raise exception 'Approved membership is required.'; end if;
  if char_length(trim(request_reason)) not between 1 and 1000 then raise exception 'A reason is required.'; end if;
  if not exists (
    select 1 from public.rooms r where r.id = target_room
      and r.room_type = 'private' and r.status = 'active'
  ) then raise exception 'The private group is not accepting membership requests.'; end if;
  if exists (select 1 from public.room_members where room_id = target_room and user_id = auth.uid()) then
    raise exception 'You are already a group member.';
  end if;
  insert into public.group_join_requests (room_id, user_id, reason, status)
  values (target_room, auth.uid(), trim(request_reason), 'pending')
  on conflict (room_id, user_id) where status = 'pending' do update
    set reason = excluded.reason, created_at = now()
  returning id into request_id;
  return request_id;
end;
$$;

create or replace function public.superadmin_set_member_status(target_user uuid, new_status text, decision_reason text)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare old_status text;
begin
  if not public.chat_is_super_admin() then raise exception 'Super administrator permission is required.'; end if;
  if new_status not in ('approved', 'rejected', 'suspended') then raise exception 'Invalid member status.'; end if;
  if char_length(trim(decision_reason)) not between 1 and 1000 then raise exception 'A reason is required.'; end if;
  if target_user = auth.uid() then raise exception 'The super administrator cannot change their own membership status.'; end if;
  select status into old_status from public.member_profiles where user_id = target_user for update;
  if not found then raise exception 'Member not found.'; end if;
  update public.member_profiles set status = new_status, updated_at = now()
    where user_id = target_user;
  insert into public.member_audit_logs (user_id, actor_id, old_status, new_status, reason)
  values (target_user, auth.uid(), old_status, new_status, trim(decision_reason));
end;
$$;

create or replace function public.superadmin_create_private_group(
  group_name text, admin_ids uuid[], source_request uuid default null
)
returns uuid language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare new_room uuid;
admin_id uuid;
begin
  if not public.chat_is_super_admin() then raise exception 'Super administrator permission is required.'; end if;
  if char_length(trim(group_name)) not between 1 and 50 then raise exception 'A valid group name is required.'; end if;
  if coalesce(cardinality(admin_ids), 0) < 1 then raise exception 'Assign at least one approved group admin.'; end if;
  if source_request is not null and not exists (
    select 1 from public.private_group_requests where id = source_request and status = 'pending'
  ) then raise exception 'The group application is no longer pending.'; end if;
  if exists (
    select 1 from unnest(admin_ids) id
    left join public.member_profiles p on p.user_id = id
    where p.status is distinct from 'approved'
  ) then raise exception 'Every group admin must be an approved member.'; end if;
  insert into public.rooms (name, created_by, room_type, status)
  values (trim(group_name), auth.uid(), 'private', 'active')
  returning id into new_room;
  for admin_id in select distinct unnest(admin_ids) loop
    insert into public.room_members (room_id, user_id, role) values (new_room, admin_id, 'admin');
  end loop;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action, details)
  values (new_room, trim(group_name), auth.uid(), 'created', jsonb_build_object('admin_ids', admin_ids));
  if source_request is not null then
    update public.private_group_requests set status = 'approved', room_id = new_room,
      decided_by = auth.uid(), decided_at = now()
      where id = source_request;
  end if;
  return new_room;
end;
$$;

create or replace function public.superadmin_reject_group_request(request_id uuid, decision_reason text)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
begin
  if not public.chat_is_super_admin() then raise exception 'Super administrator permission is required.'; end if;
  if char_length(trim(decision_reason)) not between 1 and 1000 then raise exception 'A reason is required.'; end if;
  update public.private_group_requests set status = 'rejected', decided_by = auth.uid(),
    decided_at = now(), decision_reason = trim(decision_reason)
    where id = request_id and status = 'pending';
  if not found then raise exception 'The group application is no longer pending.'; end if;
end;
$$;

create or replace function public.room_admin_review_join_request(request_id uuid, approve boolean)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare request_row public.group_join_requests%rowtype;
begin
  select * into request_row from public.group_join_requests where id = request_id for update;
  if not found then raise exception 'Join request not found.'; end if;
  if not public.chat_is_room_admin(request_row.room_id) and not public.chat_is_super_admin() then
    raise exception 'Group admin permission is required.';
  end if;
  if not exists (select 1 from public.rooms where id = request_row.room_id and status = 'active') then
    raise exception 'Locked or deleted groups cannot change membership.';
  end if;
  if request_row.status <> 'pending' then raise exception 'The join request is no longer pending.'; end if;
  if not exists (
    select 1 from public.member_profiles where user_id = request_row.user_id and status = 'approved'
  ) then raise exception 'The applicant is not an approved member.'; end if;
  update public.group_join_requests set status = case when approve then 'approved' else 'rejected' end,
    decided_by = auth.uid(), decided_at = now() where id = request_id;
  if approve then
    insert into public.room_members (room_id, user_id, role)
    values (request_row.room_id, request_row.user_id, 'member')
    on conflict (room_id, user_id) do nothing;
  end if;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action, details)
  select r.id, r.name, auth.uid(), case when approve then 'member_approved' else 'member_rejected' end,
    jsonb_build_object('user_id', request_row.user_id)
    from public.rooms r where r.id = request_row.room_id;
end;
$$;

create or replace function public.room_admin_remove_member(target_room uuid, target_user uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare member_role text;
begin
  if not public.chat_is_room_admin(target_room) and not public.chat_is_super_admin() then
    raise exception 'Group admin permission is required.';
  end if;
  if not exists (select 1 from public.rooms where id = target_room and status = 'active') then
    raise exception 'Locked or deleted groups cannot change membership.';
  end if;
  select role into member_role from public.room_members where room_id = target_room and user_id = target_user;
  if not found then raise exception 'Group member not found.'; end if;
  if member_role = 'admin' and not public.chat_is_super_admin() then
    raise exception 'Only the super administrator can remove a group admin.';
  end if;
  delete from public.room_members where room_id = target_room and user_id = target_user;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action, details)
  select r.id, r.name, auth.uid(), 'member_removed', jsonb_build_object('user_id', target_user)
    from public.rooms r where r.id = target_room;
end;
$$;

create or replace function public.room_admin_rename_group(target_room uuid, new_name text)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare old_name text;
begin
  if not public.chat_is_room_admin(target_room) and not public.chat_is_super_admin() then
    raise exception 'Group admin permission is required.';
  end if;
  if char_length(trim(new_name)) not between 1 and 50 then raise exception 'A valid group name is required.'; end if;
  update public.rooms set name = trim(new_name)
    where id = target_room and room_type = 'private' and status = 'active'
    returning name into old_name;
  if not found then raise exception 'Locked or deleted groups cannot be renamed.'; end if;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action, details)
  values (target_room, old_name, auth.uid(), 'renamed', jsonb_build_object('new_name', trim(new_name)));
end;
$$;

create or replace function public.superadmin_set_group_state(
  target_room uuid, new_state text, action_reason text
)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare old_state text;
room_label text;
begin
  if not public.chat_is_super_admin() then raise exception 'Super administrator permission is required.'; end if;
  if new_state not in ('locked', 'active', 'deleted') then raise exception 'Invalid group state.'; end if;
  if char_length(trim(action_reason)) not between 1 and 1000 then raise exception 'A reason is required.'; end if;
  select status, name into old_state, room_label from public.rooms
    where id = target_room and room_type = 'private' for update;
  if not found or old_state = 'purging' then raise exception 'Private group is unavailable for this operation.'; end if;
  if (new_state = 'locked' and old_state = 'locked')
    or (new_state = 'active' and old_state = 'active')
    or (new_state = 'deleted' and old_state = 'deleted') then
    raise exception 'The group is already in that state.';
  end if;
  if new_state = 'active' and old_state not in ('locked', 'deleted') then
    raise exception 'Only locked or deleted groups can be restored.';
  end if;
  if new_state = 'locked' then
    update public.rooms set status = 'locked', locked_at = now(), locked_by = auth.uid(),
      lock_reason = trim(action_reason) where id = target_room;
  elsif new_state = 'deleted' then
    update public.rooms set status = 'deleted', deleted_at = now(), deleted_by = auth.uid(),
      delete_reason = trim(action_reason) where id = target_room;
  else
    update public.rooms set status = 'active',
      locked_at = null, locked_by = null, lock_reason = null,
      deleted_at = null, deleted_by = null, delete_reason = null
      where id = target_room;
  end if;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action, reason, details)
  values (target_room, room_label, auth.uid(),
    case new_state when 'locked' then 'locked' when 'deleted' then 'soft_deleted' else 'restored' end,
    trim(action_reason), jsonb_build_object('from', old_state, 'to', new_state));
end;
$$;

create or replace function public.superadmin_set_legal_hold(
  target_room uuid, enable_hold boolean, action_reason text
)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare current_hold boolean;
current_state text;
room_label text;
begin
  if not public.chat_is_super_admin() then raise exception 'Super administrator permission is required.'; end if;
  if char_length(trim(action_reason)) not between 1 and 1000 then raise exception 'A reason is required.'; end if;
  select legal_hold, status, name into current_hold, current_state, room_label
    from public.rooms where id = target_room and room_type = 'private' for update;
  if not found or current_state = 'purging' then raise exception 'Private group is unavailable for this operation.'; end if;
  if current_hold = enable_hold then raise exception 'The requested retention state is already set.'; end if;
  update public.rooms set legal_hold = enable_hold, legal_hold_reason = trim(action_reason)
    where id = target_room;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action, reason)
  values (target_room, room_label, auth.uid(),
    case when enable_hold then 'legal_hold_enabled' else 'legal_hold_released' end,
    trim(action_reason));
end;
$$;

create or replace function public.chat_attachment_is_readable(object_name text)
returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage
as $$
  select auth.uid() is not null and (
    exists (
      select 1 from public.messages message
      where message.attachment_path = object_name
        and public.chat_can_read_room(message.room_id)
    )
    or exists (
      select 1 from storage.objects object
      where object.bucket_id = 'chat-attachments' and object.name = object_name
        and object.user_metadata->>'uploader_id' = auth.uid()::text
        and case
          when object.user_metadata->>'room_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then public.chat_can_write_room((object.user_metadata->>'room_id')::uuid)
          else false
        end
    )
  );
$$;
alter function public.chat_attachment_is_readable(text) owner to postgres;
revoke all on function public.chat_attachment_is_readable(text) from public, anon;
grant execute on function public.chat_attachment_is_readable(text) to authenticated, service_role;

create or replace function public.chat_can_delete_unreferenced_attachment(object_name text)
returns boolean language sql stable security definer
set search_path = pg_catalog, public, storage
as $$
  select auth.uid() is not null and exists (
    select 1 from storage.objects object
    where object.bucket_id = 'chat-attachments'
      and object.name = object_name
      and object.user_metadata->>'uploader_id' = auth.uid()::text
      and object.user_metadata->>'room_id' = split_part(object.name, '/', 1)
      and not public.chat_attachment_is_referenced(object_name)
      and case
        when split_part(object.name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then not exists (
          select 1 from public.rooms r
          where r.id = split_part(object.name, '/', 1)::uuid and r.legal_hold
        )
        else false
      end
  );
$$;
revoke all on function public.chat_can_delete_unreferenced_attachment(text) from public, anon;
grant execute on function public.chat_can_delete_unreferenced_attachment(text) to authenticated, service_role;
alter function public.chat_can_delete_unreferenced_attachment(text) owner to postgres;

drop policy if exists "authenticated can read own or messaged attachments" on storage.objects;
create policy "authenticated can read permitted group attachments" on storage.objects
for select to authenticated using (
  bucket_id = 'chat-attachments' and public.chat_attachment_is_readable(name)
);
drop policy if exists "users can clean up own chat attachments" on storage.objects;
create policy "users can clean up unreferenced permitted attachments" on storage.objects
for delete to authenticated using (
  bucket_id = 'chat-attachments'
  and public.chat_can_delete_unreferenced_attachment(name)
);

create or replace function public.chat_can_permanently_delete(target_room uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, public
as $$
  select public.chat_is_super_admin()
    and exists (select 1 from public.rooms where id = target_room and room_type = 'private'
      and not legal_hold and status <> 'purging');
$$;
revoke all on function public.chat_can_permanently_delete(uuid) from public, anon;
grant execute on function public.chat_can_permanently_delete(uuid) to authenticated, service_role;
alter function public.chat_can_permanently_delete(uuid) owner to postgres;

-- These RPCs are callable only by the trusted Edge Function service-role client.
create or replace function public.begin_group_permanent_delete(
  target_room uuid, actor uuid, paths text[], deletion_reason text
)
returns text[] language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare current_state text;
held boolean;
room_label text;
saved_paths text[];
job_state text;
begin
  if auth.role() <> 'service_role' then raise exception 'Trusted service role is required.'; end if;
  if actor <> '1256920b-010c-4792-b75e-25662ae95355'::uuid
    or not exists (
      select 1 from auth.users u
      join public.member_profiles p on p.user_id = u.id
      where u.id = actor
        and lower(u.email) = 'apinboy@gmail.com'
        and p.status = 'approved'
        and p.is_super_admin
    ) then raise exception 'Super administrator permission is required.'; end if;
  if char_length(trim(deletion_reason)) not between 1 and 1000 then raise exception 'A deletion reason is required.'; end if;
  select status, legal_hold, name into current_state, held, room_label
    from public.rooms where id = target_room and room_type = 'private' for update;
  if not found then raise exception 'Group not found.'; end if;
  if held then raise exception 'Groups under legal hold cannot be permanently deleted.'; end if;
  delete from public.group_attachment_uploads
    where room_id = target_room and created_at < now() - interval '30 minutes';
  if exists (select 1 from public.group_attachment_uploads where room_id = target_room) then
    raise exception 'An attachment upload is still in progress; retry deletion shortly.';
  end if;
  if current_state in ('active', 'locked', 'deleted') then
    if exists (select 1 from public.group_permanent_delete_jobs where room_id = target_room) then
      raise exception 'A deletion job already exists; retry cleanup instead.';
    end if;
    if exists (select 1 from unnest(coalesce(paths, '{}'::text[])) p where p not like target_room::text || '/%') then
      raise exception 'Attachment path is outside the target group.';
    end if;
    saved_paths := coalesce(paths, '{}'::text[]);
    insert into public.group_permanent_delete_jobs (room_id, object_paths, started_by, status)
    values (target_room, saved_paths, actor, 'pending');
    update public.rooms set status = 'purging' where id = target_room;
    insert into public.group_audit_logs (room_id, room_name, actor_id, action, reason, details)
    values (target_room, room_label, actor, 'permanent_delete_started', trim(deletion_reason),
      jsonb_build_object('attachment_count', cardinality(saved_paths)));
  else
    select object_paths, status into saved_paths, job_state
      from public.group_permanent_delete_jobs where room_id = target_room for update;
    if not found then raise exception 'No tracked deletion job exists for this group.'; end if;
    if job_state not in ('pending', 'failed', 'cleaned') then
      raise exception 'The tracked cleanup job is not retryable.';
    end if;
    if exists (select 1 from unnest(coalesce(paths, '{}'::text[])) p where p not like target_room::text || '/%') then
      raise exception 'Attachment path is outside the target group.';
    end if;
    saved_paths := array(
      select distinct p from unnest(saved_paths || coalesce(paths, '{}'::text[])) p order by p
    );
    update public.group_permanent_delete_jobs
      set object_paths = saved_paths, status = 'pending', last_error = null, updated_at = now()
      where room_id = target_room;
  end if;
  return saved_paths;
end;
$$;

create or replace function public.mark_group_permanent_delete_cleaned(target_room uuid, actor uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare room_state text;
declare held boolean;
declare job_actor uuid;
declare job_status text;
begin
  if auth.role() <> 'service_role' then raise exception 'Trusted service role is required.'; end if;
  if actor <> '1256920b-010c-4792-b75e-25662ae95355'::uuid
    or not exists (
      select 1 from auth.users u
      join public.member_profiles p on p.user_id = u.id
      where u.id = actor and lower(u.email) = 'apinboy@gmail.com'
        and p.status = 'approved' and p.is_super_admin
    ) then raise exception 'Super administrator permission is required.'; end if;
  select status, legal_hold into room_state, held
    from public.rooms where id = target_room and room_type = 'private' for update;
  if not found then raise exception 'Group not found.'; end if;
  if held then raise exception 'Groups under legal hold cannot be permanently deleted.'; end if;
  if room_state <> 'purging' then raise exception 'The group is not in purging state.'; end if;
  select status, started_by into job_status, job_actor
    from public.group_permanent_delete_jobs where room_id = target_room for update;
  if not found or job_status not in ('pending', 'failed') then
    raise exception 'The tracked cleanup job is not retryable.';
  end if;
  if job_actor <> actor then raise exception 'Cleanup actor does not match the super administrator.'; end if;
  update public.group_permanent_delete_jobs
    set status = 'cleaned', last_error = null, updated_at = now()
    where room_id = target_room;
end;
$$;

create or replace function public.fail_group_permanent_delete(
  target_room uuid, actor uuid, error_message text
)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare room_label text;
begin
  if auth.role() <> 'service_role' then raise exception 'Trusted service role is required.'; end if;
  if actor <> '1256920b-010c-4792-b75e-25662ae95355'::uuid then
    raise exception 'Invalid cleanup actor.';
  end if;
  select name into room_label from public.rooms where id = target_room;
  update public.group_permanent_delete_jobs set status = 'failed',
    last_error = left(coalesce(error_message, 'Storage cleanup failed.'), 1000), updated_at = now()
    where room_id = target_room and started_by = actor
      and exists (
        select 1 from public.rooms r
        where r.id = target_room and r.status = 'purging' and r.room_type = 'private'
      );
  if not found then raise exception 'No matching deletion job can be marked failed.'; end if;
  if found and room_label is not null then
    insert into public.group_audit_logs (room_id, room_name, actor_id, action, reason)
    select target_room, room_label, started_by, 'permanent_delete_failed',
      left(coalesce(error_message, 'Storage cleanup failed.'), 1000)
      from public.group_permanent_delete_jobs where room_id = target_room;
  end if;
end;
$$;

create or replace function public.complete_group_permanent_delete(target_room uuid, actor uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare room_label text;
held boolean;
room_state text;
job_status text;
job_actor uuid;
begin
  if auth.role() <> 'service_role' then raise exception 'Trusted service role is required.'; end if;
  if actor <> '1256920b-010c-4792-b75e-25662ae95355'::uuid
    or not exists (
      select 1 from auth.users u
      join public.member_profiles p on p.user_id = u.id
      where u.id = actor
        and lower(u.email) = 'apinboy@gmail.com'
        and p.status = 'approved'
        and p.is_super_admin
    ) then raise exception 'Super administrator permission is required.'; end if;
  select name, legal_hold, status into room_label, held, room_state from public.rooms
    where id = target_room and room_type = 'private' for update;
  if not found then raise exception 'Group not found.'; end if;
  if held then raise exception 'Groups under legal hold cannot be permanently deleted.'; end if;
  if room_state <> 'purging' then raise exception 'The group is not in purging state.'; end if;
  select status, started_by into job_status, job_actor
    from public.group_permanent_delete_jobs where room_id = target_room;
  if not found then
    raise exception 'No tracked deletion job exists for this group.';
  end if;
  if job_status <> 'cleaned' then raise exception 'Storage cleanup has not been confirmed.'; end if;
  if job_actor <> actor then raise exception 'Cleanup actor does not match the super administrator.'; end if;
  insert into public.group_audit_logs (room_id, room_name, actor_id, action)
  values (target_room, room_label, actor, 'permanently_deleted');
  delete from public.rooms where id = target_room;
  delete from public.group_permanent_delete_jobs where room_id = target_room;
end;
$$;

revoke all on function public.begin_group_permanent_delete(uuid, uuid, text[], text) from public, anon, authenticated;
revoke all on function public.mark_group_permanent_delete_cleaned(uuid, uuid) from public, anon, authenticated;
revoke all on function public.fail_group_permanent_delete(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.complete_group_permanent_delete(uuid, uuid) from public, anon, authenticated;
grant execute on function public.begin_group_permanent_delete(uuid, uuid, text[], text) to service_role;
grant execute on function public.mark_group_permanent_delete_cleaned(uuid, uuid) to service_role;
grant execute on function public.fail_group_permanent_delete(uuid, uuid, text) to service_role;
grant execute on function public.complete_group_permanent_delete(uuid, uuid) to service_role;
alter function public.begin_group_permanent_delete(uuid, uuid, text[], text) owner to postgres;
alter function public.mark_group_permanent_delete_cleaned(uuid, uuid) owner to postgres;
alter function public.fail_group_permanent_delete(uuid, uuid, text) owner to postgres;
alter function public.complete_group_permanent_delete(uuid, uuid) owner to postgres;

create or replace function public.prevent_group_data_delete_on_hold()
returns trigger language plpgsql security definer
set search_path = pg_catalog, public, storage
as $$
begin
  if tg_table_name = 'rooms' then
    if old.legal_hold then raise exception 'Groups under legal hold cannot be permanently deleted.'; end if;
  elsif tg_table_name = 'messages' then
    if exists (select 1 from public.rooms where id = old.room_id and legal_hold) then
      raise exception 'Messages under legal hold cannot be deleted.';
    end if;
  end if;
  return old;
end;
$$;
revoke all on function public.prevent_group_data_delete_on_hold() from public, anon, authenticated;
alter function public.prevent_group_data_delete_on_hold() owner to postgres;

drop trigger if exists prevent_held_room_delete on public.rooms;
create trigger prevent_held_room_delete before delete on public.rooms
for each row execute function public.prevent_group_data_delete_on_hold();
drop trigger if exists prevent_held_message_delete on public.messages;
create trigger prevent_held_message_delete before delete on public.messages
for each row execute function public.prevent_group_data_delete_on_hold();
revoke all on function public.request_private_group(text, text) from public, anon;
revoke all on function public.request_group_membership(uuid, text) from public, anon;
revoke all on function public.superadmin_set_member_status(uuid, text, text) from public, anon;
revoke all on function public.superadmin_create_private_group(text, uuid[], uuid) from public, anon;
revoke all on function public.superadmin_reject_group_request(uuid, text) from public, anon;
revoke all on function public.room_admin_review_join_request(uuid, boolean) from public, anon;
revoke all on function public.room_admin_remove_member(uuid, uuid) from public, anon;
revoke all on function public.room_admin_rename_group(uuid, text) from public, anon;
revoke all on function public.superadmin_set_group_state(uuid, text, text) from public, anon;
revoke all on function public.superadmin_set_legal_hold(uuid, boolean, text) from public, anon;
grant execute on function public.request_private_group(text, text) to authenticated;
grant execute on function public.request_group_membership(uuid, text) to authenticated;
grant execute on function public.superadmin_set_member_status(uuid, text, text) to authenticated;
grant execute on function public.superadmin_create_private_group(text, uuid[], uuid) to authenticated;
grant execute on function public.superadmin_reject_group_request(uuid, text) to authenticated;
grant execute on function public.room_admin_review_join_request(uuid, boolean) to authenticated;
grant execute on function public.room_admin_remove_member(uuid, uuid) to authenticated;
grant execute on function public.room_admin_rename_group(uuid, text) to authenticated;
grant execute on function public.superadmin_set_group_state(uuid, text, text) to authenticated;
grant execute on function public.superadmin_set_legal_hold(uuid, boolean, text) to authenticated;
alter function public.request_private_group(text, text) owner to postgres;
alter function public.request_group_membership(uuid, text) owner to postgres;
alter function public.superadmin_set_member_status(uuid, text, text) owner to postgres;
alter function public.superadmin_create_private_group(text, uuid[], uuid) owner to postgres;
alter function public.superadmin_reject_group_request(uuid, text) owner to postgres;
alter function public.room_admin_review_join_request(uuid, boolean) owner to postgres;
alter function public.room_admin_remove_member(uuid, uuid) owner to postgres;
alter function public.room_admin_rename_group(uuid, text) owner to postgres;
alter function public.superadmin_set_group_state(uuid, text, text) owner to postgres;
alter function public.superadmin_set_legal_hold(uuid, boolean, text) owner to postgres;

-- Make the authenticated access checks available to the upload Edge Function's user client.
grant select on public.rooms to authenticated;
