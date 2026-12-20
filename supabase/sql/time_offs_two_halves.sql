-- Allow two half-day requests on the same day (e.g. ½ vacation + ½ sick).
--
-- Before: one pending/approved time_offs row per (user_id, date), enforced by two
-- partial unique indexes. After: a day holds either one full-day row or up to two
-- half-day rows; rejected rows never count. Enforced by a BEFORE trigger that
-- raises SQLSTATE 23505 (unique_violation), so the app's existing "duplicate"
-- handling still fires. The app mirrors this rule in src/utils/dayOff.ts.
--
-- Rollback (only works while no day has two active halves):
--   drop trigger time_offs_day_capacity on public.time_offs;
--   drop function public.time_offs_day_capacity();
--   create unique index time_offs_one_active_per_user_day on public.time_offs (user_id, date)
--     where status is distinct from 'rejected';

create or replace function public.time_offs_day_capacity()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_used numeric;
begin
  if coalesce(new.status, 'approved') = 'rejected' then
    return new;
  end if;

  -- Serialise requests for the same agent + day so two inserts can't both fit.
  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text || ':' || new.date::text, 0));

  select coalesce(sum(case when coalesce(half_day, false) then 0.5 else 1 end), 0)
    into v_used
    from public.time_offs
   where user_id = new.user_id
     and date = new.date
     and id <> new.id
     and coalesce(status, 'approved') <> 'rejected';

  v_used := v_used + (case when coalesce(new.half_day, false) then 0.5 else 1 end);
  if v_used > 1 then
    raise exception 'Day off already taken for % on %', new.user_id, new.date
      using errcode = '23505';
  end if;

  return new;
end;
$$;

drop trigger if exists time_offs_day_capacity on public.time_offs;
create trigger time_offs_day_capacity
  before insert or update of user_id, date, status, half_day on public.time_offs
  for each row execute function public.time_offs_day_capacity();

drop index if exists public.time_offs_active_user_date_uidx;
drop index if exists public.time_offs_one_active_per_user_day;

-- Daily Slack roster: list an agent once even with two approved halves, and only
-- say "(half day)" when the halves don't add up to a full day.
do $$
declare
  d text := pg_get_functiondef('public.announce_shift_roster'::regproc);
begin
  if position('from public.time_offs t' in d) = 0 then
    raise exception 'announce_shift_roster changed; update this migration';
  end if;
  d := replace(d, 'from public.time_offs t',
    'from (select user_id, date, coalesce(status, ''approved'') as status, '
    || 'sum(case when half_day then 0.5 else 1 end) as off_amount '
    || 'from public.time_offs group by user_id, date, coalesce(status, ''approved'')) t');
  d := replace(d, 'case when t.half_day then', 'case when t.off_amount < 1 then');
  execute d;
end $$;
