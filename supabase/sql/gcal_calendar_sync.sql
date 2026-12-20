-- Google Calendar sync for days off (see supabase/functions/gcal/index.ts).
--
-- google_calendar_links: one row per agent who connected their calendar. Holds the
-- Google refresh token, so clients get no access at all (RLS on, no policies);
-- only the edge function (service role) reads or writes it.
--
-- The trigger on time_offs pings the edge function for every change to a day off
-- of a connected agent; the function reads the row's current state and creates,
-- updates or removes the matching OOO event. It authenticates with the vault
-- secret 'gcal_internal_secret', which the function reads via gcal_internal_secret().

create table if not exists public.google_calendar_links (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  refresh_token text not null,
  google_email text,
  timezone text not null default 'UTC',
  connected_at timestamptz not null default now(),
  last_synced_at timestamptz,
  last_error text
);
alter table public.google_calendar_links enable row level security;
revoke all on public.google_calendar_links from anon, authenticated;

create or replace function public.gcal_time_off_sync()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := coalesce(new.user_id, old.user_id);
  v_id uuid := coalesce(new.id, old.id);
  v_secret text;
begin
  if tg_op = 'UPDATE'
     and old.status is not distinct from new.status
     and old.date = new.date
     and old.half_day is not distinct from new.half_day then
    return new;
  end if;

  if not exists (select 1 from public.google_calendar_links where user_id = v_user) then
    return coalesce(new, old);
  end if;

  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'gcal_internal_secret';
  if v_secret is null then
    return coalesce(new, old);
  end if;

  perform net.http_post(
    url := 'https://qimhuzwqytputeohyjcm.supabase.co/functions/v1/gcal',
    body := jsonb_build_object('action', 'sync', 'time_off_id', v_id, 'user_id', v_user),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-gcal-secret', v_secret)
  );
  return coalesce(new, old);
end;
$$;

revoke execute on function public.gcal_time_off_sync() from public, anon, authenticated;

drop trigger if exists time_offs_gcal_sync on public.time_offs;
create trigger time_offs_gcal_sync
  after insert or update or delete on public.time_offs
  for each row execute function public.gcal_time_off_sync();

-- The edge function reads the shared secret through this; service role only.
create or replace function public.gcal_internal_secret()
returns text
language sql
security definer
set search_path = public
as $$ select decrypted_secret from vault.decrypted_secrets where name = 'gcal_internal_secret' $$;
revoke execute on function public.gcal_internal_secret() from public, anon, authenticated;
grant execute on function public.gcal_internal_secret() to service_role;

-- One-time: generate the shared secret inside the database.
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'gcal_internal_secret')
where not exists (select 1 from vault.secrets where name = 'gcal_internal_secret');
