-- Road trips: stored, read back, shared through the same links, guarded by the
-- same rules as the event they belong to.

begin;

insert into auth.users (id, instance_id, aud, role, email, encrypted_password,
                        email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
values
 ('a7770000-0000-4000-8000-0000000000a7','00000000-0000-0000-0000-000000000000',
  'authenticated','authenticated','trip-owner@brospayday.invalid','',now(),now(),now(),'{}','{"full_name":"Driver"}'),
 ('b7770000-0000-4000-8000-0000000000b7','00000000-0000-0000-0000-000000000000',
  'authenticated','authenticated','trip-guest@brospayday.invalid','',now(),now(),now(),'{}','{"full_name":"Passenger"}'),
 ('c7770000-0000-4000-8000-0000000000c7','00000000-0000-0000-0000-000000000000',
  'authenticated','authenticated','trip-stranger@brospayday.invalid','',now(),now(),now(),'{}','{"full_name":"Stranger"}');

create temporary table findings (seq serial, check_name text, passed boolean, detail text);
grant all on findings to authenticated, anon;
grant usage, select on sequence findings_seq_seq to authenticated, anon;

set local role authenticated;
set local request.jwt.claims = '{"sub":"a7770000-0000-4000-8000-0000000000a7","role":"authenticated"}';

create temporary table ctx as select (public.create_group('Road crew')).id as gid;
grant all on ctx to authenticated, anon;

insert into public.parties (id, group_id, title, party_date, currency_code, created_by)
select 'd7770000-0000-4000-8000-0000000000d7', gid, 'Khao Yai weekend', current_date, 'THB',
       'a7770000-0000-4000-8000-0000000000a7' from ctx;
-- a second event in the same workspace, to aim at
insert into public.parties (id, group_id, title, party_date, currency_code, created_by)
select 'd7770000-0000-4000-8000-0000000000e7', gid, 'Another night', current_date, 'THB',
       'a7770000-0000-4000-8000-0000000000a7' from ctx;

-- ── a member plans the trip ───────────────────────────────────────────────
insert into public.trip_days (id, party_id, label, sort_order) values
 ('f7770000-0000-4000-8000-000000000001','d7770000-0000-4000-8000-0000000000d7','',0),
 ('f7770000-0000-4000-8000-000000000002','d7770000-0000-4000-8000-0000000000d7','Park',1);

-- the other event has a trip of its own, for the link to try to reach
insert into public.trip_days (id, party_id, label, sort_order) values
 ('f7770000-0000-4000-8000-000000000077','d7770000-0000-4000-8000-0000000000e7','Elsewhere',0);

insert into public.trip_stops (id, party_id, day_id, name, lat, lng, note, sort_order) values
 ('17770000-0000-4000-8000-000000000001','d7770000-0000-4000-8000-0000000000d7',
  'f7770000-0000-4000-8000-000000000001','Central World',13.7466,100.5393,'',0),
 ('17770000-0000-4000-8000-000000000002','d7770000-0000-4000-8000-0000000000d7',
  'f7770000-0000-4000-8000-000000000001','Ayutthaya',14.3557,100.5677,'lunch',1);

insert into findings (check_name, passed, detail)
select 'a member can plan a trip on their event', count(*) = 2, count(*) || ' stops'
from public.trip_stops where party_id = 'd7770000-0000-4000-8000-0000000000d7';

insert into findings (check_name, passed, detail)
select 'adding a place is in the log, by name', count(*) = 2,
       string_agg(actor_name || ' · ' || subject, ', ' order by subject)
from public.event_log
where party_id = 'd7770000-0000-4000-8000-0000000000d7' and action = 'added_stop';

update public.parties set fuel_km_per_litre = 14.5, fuel_price_per_litre = 3290
where id = 'd7770000-0000-4000-8000-0000000000d7';
insert into findings (check_name, passed, detail)
select 'the fuel settings are kept on the event', fuel_km_per_litre = 14.5 and fuel_price_per_litre = 3290,
       fuel_km_per_litre || ' km/L at ' || fuel_price_per_litre
from public.parties where id = 'd7770000-0000-4000-8000-0000000000d7';

-- ── rows that must not exist ──────────────────────────────────────────────
do $$
begin
  insert into public.trip_stops (id, party_id, day_id, name, lat, lng)
  values ('17770000-0000-4000-8000-000000000009','d7770000-0000-4000-8000-0000000000e7',
          'f7770000-0000-4000-8000-000000000001','smuggled',1,1);
  insert into findings (check_name, passed, detail)
  values ('a stop cannot sit on another event''s day', false, 'allowed');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('a stop cannot sit on another event''s day', true, 'refused');
end $$;

do $$
begin
  insert into public.trip_stops (id, party_id, day_id, name, lat, lng)
  values ('17770000-0000-4000-8000-000000000008','d7770000-0000-4000-8000-0000000000d7',
          'f7770000-0000-4000-8000-000000000001','off the earth',123,1);
  insert into findings (check_name, passed, detail)
  values ('a latitude past the pole is refused', false, 'allowed');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('a latitude past the pole is refused', true, 'refused');
end $$;

do $$
begin
  update public.parties set fuel_km_per_litre = 0 where id = 'd7770000-0000-4000-8000-0000000000d7';
  insert into findings (check_name, passed, detail)
  values ('a car that does no km per litre is refused', false, 'allowed');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('a car that does no km per litre is refused', true, 'refused');
end $$;

-- ── a stranger sees none of it ────────────────────────────────────────────
set local request.jwt.claims = '{"sub":"c7770000-0000-4000-8000-0000000000c7","role":"authenticated"}';

insert into findings (check_name, passed, detail)
select 'a stranger reads no trip days', count(*) = 0, count(*) || ' visible' from public.trip_days;
insert into findings (check_name, passed, detail)
select 'a stranger reads no trip stops', count(*) = 0, count(*) || ' visible' from public.trip_stops;

do $$
begin
  insert into public.trip_days (id, party_id, label, sort_order)
  values ('f7770000-0000-4000-8000-000000000099','d7770000-0000-4000-8000-0000000000d7','mine now',9);
  insert into findings (check_name, passed, detail)
  values ('a stranger cannot add a day to somebody''s trip', false, 'allowed');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('a stranger cannot add a day to somebody''s trip', true, 'refused');
end $$;

do $$
declare n int;
begin
  delete from public.trip_stops where party_id = 'd7770000-0000-4000-8000-0000000000d7';
  get diagnostics n = row_count;
  insert into findings (check_name, passed, detail)
  values ('a stranger cannot delete somebody''s stops', n = 0, n || ' deleted');
end $$;

-- ── the links ─────────────────────────────────────────────────────────────
set local request.jwt.claims = '{"sub":"a7770000-0000-4000-8000-0000000000a7","role":"authenticated"}';
create temporary table codes as
select public.event_share_code('d7770000-0000-4000-8000-0000000000d7','view') as view_code,
       public.event_share_code('d7770000-0000-4000-8000-0000000000d7','edit') as edit_code;
grant all on codes to authenticated, anon;

set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

insert into findings (check_name, passed, detail)
select 'a view link carries the days, in order',
       jsonb_array_length(public.share_read(view_code) -> 'trip_days') = 2
       and public.share_read(view_code) #>> '{trip_days,1,label}' = 'Park',
       public.share_read(view_code) #>> '{trip_days}'
from codes;

insert into findings (check_name, passed, detail)
select 'and the places, with their notes',
       jsonb_array_length(public.share_read(view_code) -> 'trip_stops') = 2
       and public.share_read(view_code) #>> '{trip_stops,1,note}' = 'lunch',
       public.share_read(view_code) #>> '{trip_stops}'
from codes;

insert into findings (check_name, passed, detail)
select 'and what the fuel costs',
       (public.share_read(view_code) #>> '{party,fuel_price_per_litre}')::bigint = 3290,
       public.share_read(view_code) #>> '{party,fuel_price_per_litre}'
from codes;

do $$
declare c record;
begin
  select * into c from codes;
  perform public.share_write(c.edit_code, jsonb_build_array(jsonb_build_object(
    'table','trip_stops','op','upsert','id','17770000-0000-4000-8000-000000000003',
    'dayId','f7770000-0000-4000-8000-000000000002','order',0,
    'name','Signed out','lat',14.4,'lng',101.37,'note','')));
  insert into findings (check_name, passed, detail)
  values ('a signed-out edit link cannot add a place', false, 'allowed');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('a signed-out edit link cannot add a place', true, 'refused');
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"b7770000-0000-4000-8000-0000000000b7","role":"authenticated"}';

do $$
declare c record;
begin
  select * into c from codes;
  perform public.share_write(c.edit_code, jsonb_build_array(
    jsonb_build_object('table','trip_days','op','upsert','id','f7770000-0000-4000-8000-000000000003',
                       'label','Home','order',2),
    jsonb_build_object('table','trip_stops','op','upsert','id','17770000-0000-4000-8000-000000000004',
                       'dayId','f7770000-0000-4000-8000-000000000003','order',0,
                       'name','Khao Yai','lat',14.44,'lng',101.37,'note','camp'),
    jsonb_build_object('table','party_fuel','kmPerLitre',12,'pricePerLitre',3500,'expenseId','')
  ));
  insert into findings (check_name, passed, detail)
  values ('a signed-in edit link can add a day and a place and set the fuel', true, 'written');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('a signed-in edit link can add a day and a place and set the fuel', false, sqlerrm);
end $$;

-- and cannot reach into the other event's trip by naming its rows
do $$
declare c record;
begin
  select * into c from codes;
  perform public.share_write(c.edit_code, jsonb_build_array(jsonb_build_object(
    'table','trip_days','op','delete','id','f7770000-0000-4000-8000-000000000077')));
end $$;

reset role;

insert into findings (check_name, passed, detail)
select 'the link''s place landed on the link''s event', count(*) = 1, coalesce(max(name), 'none')
from public.trip_stops
where id = '17770000-0000-4000-8000-000000000004' and party_id = 'd7770000-0000-4000-8000-0000000000d7';

insert into findings (check_name, passed, detail)
select 'a link cannot delete a day on another event by naming it', count(*) = 1, count(*) || ' still there'
from public.trip_days where id = 'f7770000-0000-4000-8000-000000000077';

insert into findings (check_name, passed, detail)
select 'the link set the fuel', fuel_km_per_litre = 12 and fuel_price_per_litre = 3500,
       fuel_km_per_litre || ' / ' || fuel_price_per_litre
from public.parties where id = 'd7770000-0000-4000-8000-0000000000d7';

insert into findings (check_name, passed, detail)
select 'a link edit is logged under the person who signed in', count(*) = 1, coalesce(max(actor_name), 'none')
from public.event_log
where party_id = 'd7770000-0000-4000-8000-0000000000d7'
  and action = 'added_stop' and actor_id = 'b7770000-0000-4000-8000-0000000000b7';

-- ── and the event can still be deleted with a trip on it ──────────────────
set local role authenticated;
set local request.jwt.claims = '{"sub":"a7770000-0000-4000-8000-0000000000a7","role":"authenticated"}';
do $$
begin
  delete from public.parties where id = 'd7770000-0000-4000-8000-0000000000d7';
  insert into findings (check_name, passed, detail)
  values ('an event with a road trip on it can still be deleted', true, 'deleted');
exception when others then
  insert into findings (check_name, passed, detail)
  values ('an event with a road trip on it can still be deleted', false, sqlerrm);
end $$;

reset role;
insert into findings (check_name, passed, detail)
select 'and its trip goes with it', count(*) = 0, count(*) || ' rows left'
from public.trip_stops where party_id = 'd7770000-0000-4000-8000-0000000000d7';

select seq, case when passed then 'ok  ' else 'FAIL' end as result, check_name, detail
from findings order by seq;

rollback;
