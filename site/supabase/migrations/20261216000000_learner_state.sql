-- A learner's own state: profile, preferences, lesson progress, bookmarks,
-- notes, activity and gate evidence. Course content lives in the repository,
-- never here. Every row belongs to one user and only that user can read or
-- change it (static site + supabase-js + RLS, no server of our own).

-- Profile and preferences -----------------------------------------------------

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (char_length(display_name) <= 80),
  avatar_path text check (char_length(avatar_path) <= 200),
  -- Onboarding answers: goals, level, chosen track.
  onboarding jsonb not null default '{}'::jsonb check (pg_column_size(onboarding) <= 4096),
  -- Theme, text size, contrast, motion, dyslexia font, streaks, time zone.
  preferences jsonb not null default '{}'::jsonb check (pg_column_size(preferences) <= 4096),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Progress: one row per page the learner has ticked anything on. "complete" is
-- self-reported for lessons.
create table public.lesson_progress (
  user_id uuid not null references auth.users (id) on delete cascade default auth.uid(),
  page_url text not null check (page_url ~ '^/[a-z0-9/_.-]*/$' and char_length(page_url) <= 300),
  checks text[] not null default '{}' check (cardinality(checks) <= 100),
  complete boolean not null default false,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, page_url)
);

create table public.bookmarks (
  user_id uuid not null references auth.users (id) on delete cascade default auth.uid(),
  page_url text not null check (page_url ~ '^/[a-z0-9/_.-]*/$' and char_length(page_url) <= 300),
  title text not null check (char_length(title) <= 300),
  created_at timestamptz not null default now(),
  primary key (user_id, page_url)
);

-- Notes are private. One note per page.
create table public.notes (
  user_id uuid not null references auth.users (id) on delete cascade default auth.uid(),
  page_url text not null check (page_url ~ '^/[a-z0-9/_.-]*/$' and char_length(page_url) <= 300),
  body text not null check (char_length(body) <= 20000),
  updated_at timestamptz not null default now(),
  primary key (user_id, page_url)
);

-- Activity history: what the learner did and when. No points.
create table public.activity (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade default auth.uid(),
  kind text not null check (kind in ('started', 'completed', 'reopened', 'bookmarked', 'evidence')),
  page_url text not null check (page_url ~ '^/[a-z0-9/_.-]*/$' and char_length(page_url) <= 300),
  title text not null check (char_length(title) <= 300),
  at timestamptz not null default now(),
  unique (user_id, kind, page_url, at)
);
create index activity_user_at on public.activity (user_id, at desc);

-- Gate and milestone evidence: the pasted output, checked in the
-- browser, and what the check found.
create table public.evidence (
  user_id uuid not null references auth.users (id) on delete cascade default auth.uid(),
  page_url text not null check (page_url ~ '^/[a-z0-9/_.-]*/$' and char_length(page_url) <= 300),
  passed boolean not null,
  summary jsonb not null default '{}'::jsonb check (pg_column_size(summary) <= 8192),
  output text not null check (char_length(output) <= 50000),
  recorded_at timestamptz not null default now(),
  primary key (user_id, page_url)
);

-- Row Level Security ----------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.lesson_progress enable row level security;
alter table public.bookmarks enable row level security;
alter table public.notes enable row level security;
alter table public.activity enable row level security;
alter table public.evidence enable row level security;

create policy "own profile: read" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);
create policy "own profile: update" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

do $$
declare t text;
begin
  foreach t in array array['lesson_progress', 'bookmarks', 'notes', 'activity', 'evidence'] loop
    execute format('create policy "own rows: read" on public.%I for select to authenticated using ((select auth.uid()) = user_id)', t);
    execute format('create policy "own rows: insert" on public.%I for insert to authenticated with check ((select auth.uid()) = user_id)', t);
    execute format('create policy "own rows: update" on public.%I for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id)', t);
    execute format('create policy "own rows: delete" on public.%I for delete to authenticated using ((select auth.uid()) = user_id)', t);
  end loop;
end $$;

-- Only signed-in users reach these tables, and RLS narrows that to their rows.
revoke all on public.profiles, public.lesson_progress, public.bookmarks, public.notes, public.activity, public.evidence from anon;
revoke all on public.profiles, public.lesson_progress, public.bookmarks, public.notes, public.activity, public.evidence from authenticated;
grant select, update (display_name, avatar_path, onboarding, preferences, updated_at) on public.profiles to authenticated;
grant select, insert, update, delete on public.lesson_progress, public.bookmarks, public.notes, public.evidence to authenticated;
grant select, insert, delete on public.activity to authenticated;

-- A profile row for every new user -------------------------------------------

create function public.create_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, left(coalesce(new.raw_user_meta_data ->> 'name', new.raw_user_meta_data ->> 'full_name'), 80));
  return new;
end $$;
revoke execute on function public.create_profile() from public, anon, authenticated;

create trigger create_profile after insert on auth.users
  for each row execute function public.create_profile();

create function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger touch before update on public.profiles for each row execute function public.touch_updated_at();
create trigger touch before update on public.lesson_progress for each row execute function public.touch_updated_at();
create trigger touch before update on public.notes for each row execute function public.touch_updated_at();

-- Profile pictures: avatars/<user id>/<file>, owner only ----

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 1048576, array['image/png', 'image/jpeg', 'image/webp']);

create policy "own avatar: read" on storage.objects for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own avatar: write" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own avatar: replace" on storage.objects for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own avatar: delete" on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
