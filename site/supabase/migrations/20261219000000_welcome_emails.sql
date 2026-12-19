-- Queue a welcome after an address is first confirmed. OAuth can already
-- have a confirmed address when the row is inserted.
create table public.welcome_emails (
  user_id uuid primary key references auth.users (id) on delete cascade,
  recipient text not null,
  first_attempt_at timestamptz,
  sent_at timestamptz
);

alter table public.welcome_emails enable row level security;
revoke all on public.welcome_emails from public, anon, authenticated;
grant select, update (first_attempt_at, sent_at) on public.welcome_emails to service_role;

create function public.queue_welcome_email() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or new.email_confirmed_at is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.email_confirmed_at is not null then
    return new;
  end if;

  insert into public.welcome_emails (user_id, recipient)
  values (new.id, new.email)
  on conflict (user_id) do nothing;
  return new;
end;
$$;

revoke execute on function public.queue_welcome_email() from public, anon, authenticated;

create trigger queue_welcome_email
after insert or update of email_confirmed_at on auth.users
for each row execute function public.queue_welcome_email();
