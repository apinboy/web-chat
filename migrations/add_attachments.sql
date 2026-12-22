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
   attachment_path ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](jpg|jpeg|png|webp|pdf|docx|xlsx|zip)$'
  )
);

drop policy if exists "signed in can send messages" on public.messages;
create policy "signed in can send messages" on public.messages
for insert to authenticated with check (
  (select auth.uid()) = user_id and
  (attachment_path is null or (
    (storage.foldername(attachment_path))[1] = room_id::text and
    (storage.foldername(attachment_path))[2] = user_id::text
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
create policy "authenticated can read chat attachments" on storage.objects
for select to authenticated using (bucket_id = 'chat-attachments');

drop policy if exists "users can upload own chat attachments" on storage.objects;
create policy "users can upload own chat attachments" on storage.objects
for insert to authenticated with check (
  bucket_id = 'chat-attachments' and owner_id = (select auth.uid()::text) and
  (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and
  (storage.foldername(name))[2] = (select auth.uid()::text) and
  exists (select 1 from public.rooms where id::text = (storage.foldername(name))[1]) and
  storage.filename(name) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](jpg|jpeg|png|webp|pdf|docx|xlsx|zip)$'
);

drop policy if exists "users can clean up own chat attachments" on storage.objects;
create policy "users can clean up own chat attachments" on storage.objects
for delete to authenticated using (
  bucket_id = 'chat-attachments' and owner_id = (select auth.uid()::text) and
  (storage.foldername(name))[2] = (select auth.uid()::text)
);
