-- Add private chat attachments without recreating rooms or messages.
alter table public.messages
  add column if not exists attachment_path text,
  add column if not exists attachment_name text,
  add column if not exists attachment_mime text,
  add column if not exists attachment_size bigint;

alter table public.messages drop constraint if exists messages_content_check;
alter table public.messages add constraint messages_content_check check (
  char_length(trim(content)) <= 2000 and
  (char_length(trim(content)) > 0 or attachment_path is not null)
);
alter table public.messages drop constraint if exists messages_attachment_metadata_check;
alter table public.messages add constraint messages_attachment_metadata_check check (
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
);

-- SECURITY DEFINER helpers isolate cross-table RLS checks and avoid policy recursion.
-- They use a fixed search_path and expose only narrowly scoped booleans.
create or replace function public.chat_attachment_is_owned(
   object_name text,
   expected_room_id uuid,
   expected_mime text
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, storage
as $$
   select auth.uid() is not null
     and exists (
       select 1
       from storage.objects object
       where object.bucket_id = 'chat-attachments'
         and object.name = object_name
         and object.user_metadata->>'uploader_id' = auth.uid()::text
         and object.user_metadata->>'room_id' = expected_room_id::text
         and object.metadata->>'mimetype' = expected_mime
     );
$$;

create or replace function public.chat_attachment_is_readable(object_name text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, storage
as $$
   select auth.uid() is not null
     and (
       exists (
         select 1
         from storage.objects object
         where object.bucket_id = 'chat-attachments'
           and object.name = object_name
           and object.user_metadata->>'uploader_id' = auth.uid()::text
       )
       or exists (
         select 1
         from public.messages message
         where message.attachment_path = object_name
       )
     );
$$;

create or replace function public.chat_attachment_is_referenced(object_name text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, storage
as $$
   select exists (
     select 1
     from public.messages message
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

drop policy if exists "signed in can send messages" on public.messages;
create policy "signed in can send messages" on public.messages
for insert to authenticated with check (
  (select auth.uid()) = user_id and
  (attachment_path is null or (
    public.chat_attachment_is_owned(attachment_path, room_id, attachment_mime)
  ))
);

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

drop policy if exists "authenticated can read chat attachments" on storage.objects;
drop policy if exists "authenticated can read own or messaged attachments" on storage.objects;
create policy "authenticated can read own or messaged attachments" on storage.objects
for select to authenticated using (
  bucket_id = 'chat-attachments'
  and public.chat_attachment_is_readable(name)
);

drop policy if exists "users can upload own chat attachments" on storage.objects;

drop policy if exists "users can clean up own chat attachments" on storage.objects;
create policy "users can clean up own chat attachments" on storage.objects
for delete to authenticated using (
  bucket_id = 'chat-attachments'
  and user_metadata->>'uploader_id' = (select auth.uid()::text)
  and not public.chat_attachment_is_referenced(name)
);
