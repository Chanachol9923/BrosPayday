-- Road trips.
--
-- A trip belongs to an event, not beside it: the same people, the same share
-- link, the same rules about who may change what. The fuel it burns becomes an
-- ordinary expense on that event, so it is split and proved like everything else.
--
-- Days and stops are rows, not a blob of JSON on the event. Two people adding
-- places to the same trip at once must not overwrite each other, which is the
-- same reason expenses are rows.

-- ── days ───────────────────────────────────────────────────────────────────

create table if not exists public.trip_days (
  id         uuid primary key,
  party_id   uuid not null references public.parties on delete cascade,
  label      text not null default '',
  sort_order int not null default 0,
  -- lets a stop insist that its day belongs to the same event as itself
  unique (id, party_id)
);

create index if not exists trip_days_party_idx on public.trip_days (party_id, sort_order);

-- ── stops ──────────────────────────────────────────────────────────────────

create table if not exists public.trip_stops (
  id         uuid primary key,
  party_id   uuid not null references public.parties on delete cascade,
  day_id     uuid not null,
  name       text not null default '',
  lat        double precision not null check (lat between -90 and 90),
  lng        double precision not null check (lng between -180 and 180),
  note       text not null default '',
  sort_order int not null default 0,
  -- A stop cannot sit on another event's day, whatever a client sends.
  foreign key (day_id, party_id) references public.trip_days (id, party_id) on delete cascade
);

create index if not exists trip_stops_party_idx on public.trip_stops (party_id, day_id, sort_order);

-- ── what driving it costs ─────────────────────────────────────────────────

alter table public.parties
  add column if not exists fuel_km_per_litre real check (fuel_km_per_litre is null or fuel_km_per_litre > 0),
  add column if not exists fuel_price_per_litre bigint check (fuel_price_per_litre is null or fuel_price_per_litre >= 0),
  add column if not exists fuel_expense_id uuid;

-- ── who may touch them: exactly whoever may touch the event ──────────────

alter table public.trip_days enable row level security;
alter table public.trip_stops enable row level security;

drop policy if exists "people with access read trip days" on public.trip_days;
create policy "people with access read trip days"
  on public.trip_days for select using (public.can_touch_party(party_id));
drop policy if exists "people with access add trip days" on public.trip_days;
create policy "people with access add trip days"
  on public.trip_days for insert with check (public.can_touch_party(party_id));
drop policy if exists "people with access change trip days" on public.trip_days;
create policy "people with access change trip days"
  on public.trip_days for update
  using (public.can_touch_party(party_id)) with check (public.can_touch_party(party_id));
drop policy if exists "people with access remove trip days" on public.trip_days;
create policy "people with access remove trip days"
  on public.trip_days for delete using (public.can_touch_party(party_id));

drop policy if exists "people with access read trip stops" on public.trip_stops;
create policy "people with access read trip stops"
  on public.trip_stops for select using (public.can_touch_party(party_id));
drop policy if exists "people with access add trip stops" on public.trip_stops;
create policy "people with access add trip stops"
  on public.trip_stops for insert with check (public.can_touch_party(party_id));
drop policy if exists "people with access change trip stops" on public.trip_stops;
create policy "people with access change trip stops"
  on public.trip_stops for update
  using (public.can_touch_party(party_id)) with check (public.can_touch_party(party_id));
drop policy if exists "people with access remove trip stops" on public.trip_stops;
create policy "people with access remove trip stops"
  on public.trip_stops for delete using (public.can_touch_party(party_id));

-- The audit's rule, applied from the start: RLS is never consulted about these.
revoke truncate, references, trigger on public.trip_days, public.trip_stops from anon, authenticated;

-- ── the log ────────────────────────────────────────────────────────────────
--
-- Adding and removing places is recorded; reordering is not, or one drag would
-- write a line for every stop it shuffled. Guarded on the event still existing,
-- because deleting an event cascades here after the event row is already gone
-- (the lesson of 0007).

create or replace function public.log_trip_stop_change()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  pid uuid := coalesce(new.party_id, old.party_id);
begin
  if not exists (select 1 from public.parties where id = pid) then
    return coalesce(new, old);
  end if;
  if tg_op = 'UPDATE' and new.name is not distinct from old.name then
    return new;
  end if;

  insert into public.event_log (party_id, actor_id, actor_name, action, subject)
  values (
    pid, auth.uid(), public.log_actor_name(),
    case tg_op when 'INSERT' then 'added_stop' when 'DELETE' then 'removed_stop' else 'renamed_stop' end,
    coalesce(new.name, old.name, '')
  );
  return coalesce(new, old);
end;
$$;

revoke execute on function public.log_trip_stop_change() from anon, authenticated;

drop trigger if exists trip_stops_logged on public.trip_stops;
create trigger trip_stops_logged
  after insert or update or delete on public.trip_stops
  for each row execute function public.log_trip_stop_change();

-- ── live ───────────────────────────────────────────────────────────────────

do $$
begin
  alter publication supabase_realtime add table public.trip_days;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.trip_stops;
exception when duplicate_object then null;
end $$;

-- ── the link: reading ─────────────────────────────────────────────────────
--
-- The fuel settings ride along in the party row itself. Days and stops come as
-- their own lists, ordered, the shape the client already folds.

create or replace function public.share_read(tok text)
returns jsonb
language plpgsql
stable
security definer set search_path = public
as $$
declare
  pid uuid;
  result jsonb;
begin
  pid := public.share_party_id(tok, false);
  if pid is null then
    raise exception 'link not found';
  end if;

  select jsonb_build_object(
    'role',   (select role from public.party_shares where token = tok),
    'party',  to_jsonb(p) - 'group_id' - 'created_by',
    'people', coalesce((
      select jsonb_agg(to_jsonb(pp) order by pp.sort_order)
      from public.party_people pp where pp.party_id = pid
    ), '[]'::jsonb),
    'expenses', coalesce((
      select jsonb_agg(
        to_jsonb(e) - 'created_by' || jsonb_build_object(
          'shares', coalesce((
            select jsonb_agg(jsonb_build_object(
              'person_id', s.person_id,
              'weight',    s.weight,
              'extra',     s.extra
            ))
            from public.expense_shares s where s.expense_id = e.id
          ), '[]'::jsonb)
        ) order by e.sort_order
      )
      from public.expenses e where e.party_id = pid
    ), '[]'::jsonb),
    'photos', coalesce((
      select jsonb_agg(to_jsonb(ph) - 'created_by')
      from public.photos ph where ph.party_id = pid
    ), '[]'::jsonb),
    'repayments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'from_person', r.from_person,
        'to_person',   r.to_person,
        'amount_paid', r.amount_paid
      ))
      from public.repayments r where r.party_id = pid
    ), '[]'::jsonb),
    'payees', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', y.display_name,
        'promptpay_id', y.promptpay_id
      ))
      from public.payees y
      where y.group_id = p.group_id
        and y.promptpay_id is not null
        and exists (
          select 1 from public.party_people pp
          where pp.party_id = pid and lower(pp.name) = lower(y.display_name)
        )
    ), '[]'::jsonb),
    'trip_days', coalesce((
      select jsonb_agg(jsonb_build_object('id', d.id, 'label', d.label) order by d.sort_order)
      from public.trip_days d where d.party_id = pid
    ), '[]'::jsonb),
    'trip_stops', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'day_id', t.day_id, 'name', t.name,
        'lat', t.lat, 'lng', t.lng, 'note', t.note
      ) order by t.sort_order)
      from public.trip_stops t where t.party_id = pid
    ), '[]'::jsonb)
  )
  into result
  from public.parties p
  where p.id = pid;

  return result;
end;
$$;

-- ── the link: writing ─────────────────────────────────────────────────────
--
-- Everything from 0010, plus the trip. Every trip row is pinned to the link's
-- own event: a stop naming another event's day fails the foreign key, and an
-- upsert of an id that belongs elsewhere matches nothing.

create or replace function public.share_write(tok text, ops jsonb)
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  pid uuid;
  op jsonb;
  share_row jsonb;
begin
  pid := public.share_party_id(tok, true);
  if pid is null then
    raise exception 'this link cannot make changes';
  end if;

  if auth.uid() is null then
    raise exception 'sign in to change anything with this link';
  end if;

  for op in select * from jsonb_array_elements(ops)
  loop
    case op ->> 'table'

      when 'party_people' then
        if op ->> 'op' = 'upsert' then
          insert into public.party_people (id, party_id, name, sort_order)
          values ((op ->> 'id')::uuid, pid, coalesce(op ->> 'name', ''), coalesce((op ->> 'order')::int, 0))
          on conflict (id) do update
            set name = excluded.name, sort_order = excluded.sort_order
            where public.party_people.party_id = pid;
        else
          delete from public.party_people where id = (op ->> 'id')::uuid and party_id = pid;
        end if;

      when 'expenses' then
        if op ->> 'op' = 'upsert' then
          insert into public.expenses (id, party_id, name, amount, payer_id, sort_order)
          values (
            (op ->> 'id')::uuid, pid,
            coalesce(op #>> '{item,name}', ''),
            coalesce((op #>> '{item,amount}')::bigint, 0),
            nullif(op #>> '{item,payerId}', '')::uuid,
            coalesce((op ->> 'order')::int, 0)
          )
          on conflict (id) do update
            set name = excluded.name,
                amount = excluded.amount,
                payer_id = excluded.payer_id,
                sort_order = excluded.sort_order,
                updated_at = now()
            where public.expenses.party_id = pid;
        else
          delete from public.expenses where id = (op ->> 'id')::uuid and party_id = pid;
        end if;

      when 'expense_shares' then
        if exists (select 1 from public.expenses e where e.id = (op ->> 'expenseId')::uuid and e.party_id = pid) then
          delete from public.expense_shares where expense_id = (op ->> 'expenseId')::uuid;
          for share_row in select * from jsonb_array_elements(op -> 'shares')
          loop
            insert into public.expense_shares (expense_id, person_id, weight, extra)
            values (
              (op ->> 'expenseId')::uuid,
              (share_row ->> 'personId')::uuid,
              greatest(1, coalesce((share_row ->> 'weight')::int, 1)),
              greatest(0, coalesce((share_row ->> 'extra')::bigint, 0))
            )
            on conflict (expense_id, person_id) do update
              set weight = excluded.weight, extra = excluded.extra;
          end loop;
        end if;

      when 'repayments' then
        if op ->> 'op' = 'upsert' then
          insert into public.repayments (party_id, from_person, to_person, amount_paid, updated_by)
          values (pid, (op ->> 'fromId')::uuid, (op ->> 'toId')::uuid,
                  greatest(0, coalesce((op ->> 'amountPaid')::bigint, 0)), auth.uid())
          on conflict (party_id, from_person, to_person) do update
            set amount_paid = excluded.amount_paid, updated_at = now(), updated_by = auth.uid();
        else
          delete from public.repayments
          where party_id = pid
            and from_person = (op ->> 'fromId')::uuid
            and to_person = (op ->> 'toId')::uuid;
        end if;

      when 'trip_days' then
        if op ->> 'op' = 'upsert' then
          insert into public.trip_days (id, party_id, label, sort_order)
          values ((op ->> 'id')::uuid, pid, coalesce(op ->> 'label', ''), coalesce((op ->> 'order')::int, 0))
          on conflict (id) do update
            set label = excluded.label, sort_order = excluded.sort_order
            where public.trip_days.party_id = pid;
        else
          delete from public.trip_days where id = (op ->> 'id')::uuid and party_id = pid;
        end if;

      when 'trip_stops' then
        if op ->> 'op' = 'upsert' then
          insert into public.trip_stops (id, party_id, day_id, name, lat, lng, note, sort_order)
          values (
            (op ->> 'id')::uuid, pid, (op ->> 'dayId')::uuid,
            coalesce(op ->> 'name', ''),
            (op ->> 'lat')::double precision, (op ->> 'lng')::double precision,
            coalesce(op ->> 'note', ''), coalesce((op ->> 'order')::int, 0)
          )
          on conflict (id) do update
            set day_id = excluded.day_id, name = excluded.name, lat = excluded.lat, lng = excluded.lng,
                note = excluded.note, sort_order = excluded.sort_order
            where public.trip_stops.party_id = pid;
        else
          delete from public.trip_stops where id = (op ->> 'id')::uuid and party_id = pid;
        end if;

      when 'party_fuel' then
        update public.parties
        set fuel_km_per_litre = nullif(op ->> 'kmPerLitre', '')::real,
            -- greatest() skips nulls, so an unset price has to stay unset by hand
            fuel_price_per_litre = case when nullif(op ->> 'pricePerLitre', '') is null then null
                                        else greatest(0, (op ->> 'pricePerLitre')::bigint) end,
            fuel_expense_id = nullif(op ->> 'expenseId', '')::uuid
        where id = pid;

      else
        null;
    end case;
  end loop;

  update public.parties set updated_at = now() where id = pid;
end;
$$;
