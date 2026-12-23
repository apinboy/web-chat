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
