-- One learner can't fill the database. The limits are far above what the
-- course can produce: the site has about 1,000 pages.

-- Activity: keep the newest 5,000 rows of a learner. The site loads 500.
create function public.keep_newest_activity() returns trigger
language plpgsql set search_path = '' as $$
declare
  learner uuid;
begin
  for learner in select distinct user_id from new_rows loop
    delete from public.activity
    where id in (
      select id from public.activity
      where user_id = learner
      order by at desc, id desc
      offset 5000
    );
  end loop;
  return null;
end $$;
revoke execute on function public.keep_newest_activity() from public, anon, authenticated;

create trigger keep_newest after insert on public.activity
  referencing new table as new_rows
  for each statement execute function public.keep_newest_activity();

-- The other tables refuse a change that takes a learner over the limit.
-- Arguments: the most rows, the most bytes, and the columns to measure.
create function public.refuse_over_limit() returns trigger
language plpgsql set search_path = '' as $$
declare
  learner uuid;
  used_rows bigint;
  used_bytes bigint;
begin
  for learner in select distinct user_id from new_rows loop
    -- Two saves at the same moment would each miss the other's rows, so the
    -- second one waits here until the first is finished.
    perform pg_advisory_xact_lock(hashtextextended(tg_table_name || learner::text, 0));
    execute format('select count(*), coalesce(sum(%s), 0) from public.%I where user_id = $1', tg_argv[2], tg_table_name)
      into used_rows, used_bytes using learner;
    if used_rows > tg_argv[0]::bigint or used_bytes > tg_argv[1]::bigint then
      raise exception 'Your account has no more room for this (%).', tg_table_name using errcode = 'check_violation';
    end if;
  end loop;
  return null;
end $$;
revoke execute on function public.refuse_over_limit() from public, anon, authenticated;

create trigger limit_insert after insert on public.lesson_progress referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '2000000', 'pg_column_size(checks)');
create trigger limit_update after update on public.lesson_progress referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '2000000', 'pg_column_size(checks)');

create trigger limit_insert after insert on public.bookmarks referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '2000000', 'pg_column_size(title)');

create trigger limit_insert after insert on public.notes referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '5000000', 'pg_column_size(body)');
create trigger limit_update after update on public.notes referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '5000000', 'pg_column_size(body)');

create trigger limit_insert after insert on public.evidence referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '5000000', 'pg_column_size(output) + pg_column_size(summary)');
create trigger limit_update after update on public.evidence referencing new table as new_rows
  for each statement execute function public.refuse_over_limit('2000', '5000000', 'pg_column_size(output) + pg_column_size(summary)');

-- The site has no picture upload, so nobody needs to write to this folder.
drop policy "own avatar: write" on storage.objects;
drop policy "own avatar: replace" on storage.objects;
