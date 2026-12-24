-- Phase 4.1A: Fixed administrator identity and unique display names.
-- This migration does not remove existing member records.
-- Keep is_super_admin until frontend and Edge Functions are migrated.

begin;

-- 1. Confirm the fixed administrator exists and matches the expected email.
do $$
begin
  if not exists (
    select 1
    from auth.users
    where id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
      and lower(email) = 'linjashi53@gmail.com'
  ) then
    raise exception 'Fixed administrator Auth identity was not found.';
  end if;

  if not exists (
    select 1
    from public.member_profiles
    where user_id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
  ) then
    raise exception 'Fixed administrator member profile was not found.';
  end if;
end;
$$;

-- 2. Normalize and validate existing names before changing anything.
do $$
begin
  if exists (
    select 1
    from public.member_profiles
    where char_length(btrim(display_name)) not between 1 and 50
  ) then
    raise exception 'Existing display names contain invalid lengths.';
  end if;

  if exists (
    select 1
    from public.member_profiles
    where display_name like '%管理員%'
      and user_id <> '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
  ) then
    raise exception 'A regular member already uses a reserved administrator name.';
  end if;

  if exists (
    select 1
    from public.member_profiles
    group by lower(btrim(display_name))
    having count(*) > 1
  ) then
    raise exception 'Duplicate display names already exist.';
  end if;

  if exists (
    select 1
    from public.member_profiles
    where lower(btrim(display_name)) = lower('管理員')
      and user_id <> '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
  ) then
    raise exception 'The reserved administrator display name is already occupied.';
  end if;
end;
$$;

-- 3. Verify the reserved name is available.
do $$
begin
  if exists (
    select 1
    from public.member_profiles
    where lower(btrim(display_name)) = lower('管理員')
      and user_id <> '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
  ) then
    raise exception 'The reserved administrator name is already occupied.';
  end if;
end;
$$;

-- 3. Set the fixed administrator name.
update public.member_profiles
set display_name = '管理員',
    updated_at = now()
where user_id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid;

-- 4. Enforce name rules at the database level.
alter table public.member_profiles
  add constraint member_profiles_display_name_rules
  check (
    char_length(btrim(display_name)) between 1 and 50
    and (
      (
        user_id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
        and display_name = '管理員'
      )
      or
      (
        user_id <> '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
        and display_name not like '%管理員%'
      )
    )
  );

create unique index member_profiles_display_name_unique_idx
on public.member_profiles (lower(btrim(display_name)));

-- 5. Prevent changes to the fixed administrator's display name.
create or replace function public.chat_protect_fixed_admin_name()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'UPDATE'
     and new.user_id is distinct from old.user_id then
    raise exception 'Member user ID cannot be changed.';
  end if;

  if new.user_id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
     and new.display_name <> '管理員' then
    raise exception 'The fixed administrator display name cannot be changed.';
  end if;

  if tg_op = 'UPDATE'
     and old.user_id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
     and new.display_name is distinct from old.display_name then
    raise exception 'The fixed administrator display name cannot be changed.';
  end if;

  return new;
end;
$$;

revoke all on function public.chat_protect_fixed_admin_name()
from public, anon, authenticated;

drop trigger if exists chat_protect_fixed_admin_name
on public.member_profiles;

create trigger chat_protect_fixed_admin_name
before insert or update
on public.member_profiles
for each row
execute function public.chat_protect_fixed_admin_name();

-- 6. Fix Auth profile synchronization.
-- Existing display names are preserved when Auth metadata changes.
create or replace function public.chat_sync_member_profile()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  initial_name text;
begin
  if new.id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid
     and lower(coalesce(new.email, '')) <> 'linjashi53@gmail.com' then
    raise exception 'Fixed administrator identity mismatch.';
  end if;

  -- Existing members: preserve display name and approval status.
  if exists (
    select 1
    from public.member_profiles
    where user_id = new.id
  ) then
    update public.member_profiles
    set email = coalesce(new.email, ''),
        is_super_admin = (
          new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid
          and lower(coalesce(new.email, '')) = 'apinboy@gmail.com'
        ),
        updated_at = now()
    where user_id = new.id;

    return new;
  end if;

  -- Fixed group administrator.
  if new.id = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid then
    if lower(coalesce(new.email, '')) <> 'linjashi53@gmail.com' then
      raise exception 'Fixed administrator identity mismatch.';
    end if;

    initial_name := '管理員';

  -- Regular members.
  else
    initial_name := btrim(
      new.raw_user_meta_data->>'display_name'
    );

    if initial_name is null
       or char_length(initial_name) not between 1 and 50 then
      raise exception 'A display name of 1 to 50 characters is required.';
    end if;

    if initial_name like '%管理員%' then
      raise exception 'Display name cannot contain the reserved administrator title.';
    end if;
  end if;

  insert into public.member_profiles (
    user_id,
    email,
    display_name,
    status,
    is_super_admin
  )
  values (
    new.id,
    coalesce(new.email, ''),
    initial_name,
    case
      when new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid
       and lower(coalesce(new.email, '')) = 'apinboy@gmail.com'
      then 'approved'
      else 'pending'
    end,
    new.id = '1256920b-010c-4792-b75e-25662ae95355'::uuid
      and lower(coalesce(new.email, '')) = 'apinboy@gmail.com'
  );

  return new;
end;
$$;


-- 7. Allow members to change only their own display name.
create or replace function public.update_my_display_name(new_name text)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  cleaned_name text;
begin
  if auth.role() is distinct from 'authenticated'
     or auth.uid() is null then
    raise exception 'Authentication is required.';
  end if;

  if auth.uid() = '2522b297-a8ef-4623-959d-4866b3ac03ff'::uuid then
    raise exception 'The fixed administrator cannot change their display name.';
  end if;

  if public.chat_is_super_admin() then
    raise exception 'The super administrator cannot change their display name here.';
  end if;

  cleaned_name := btrim(new_name);

  if cleaned_name is null
     or char_length(cleaned_name) not between 1 and 50 then
    raise exception 'Display name must contain 1 to 50 characters.';
  end if;

  if cleaned_name like '%管理員%' then
    raise exception 'Display name cannot contain the reserved administrator title.';
  end if;

  update public.member_profiles
  set display_name = cleaned_name,
      updated_at = now()
  where user_id = auth.uid()
    and status = 'approved';

  if not found then
    raise exception 'An approved member profile is required.';
  end if;

  return cleaned_name;

exception
  when unique_violation then
    raise exception 'This display name is already in use.';
end;
$$;

-- 8. RPC permissions.
revoke all on function public.update_my_display_name(text)
from public, anon, authenticated, service_role;

grant execute on function public.update_my_display_name(text)
to authenticated;

alter function public.update_my_display_name(text)
owner to postgres;

alter function public.chat_sync_member_profile()
owner to postgres;

alter function public.chat_protect_fixed_admin_name()
owner to postgres;

-- Member profiles remain read-only through direct client table access.
revoke insert, update, delete
on public.member_profiles
from anon, authenticated;

commit;
