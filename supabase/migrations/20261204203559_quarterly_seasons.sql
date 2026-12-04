select pg_advisory_xact_lock(84201935);

create table private.seasons (
  id integer generated always as identity primary key,
  name text not null,
  starts_at timestamptz not null unique,
  ends_at timestamptz,
  closed_at timestamptz,
  starting_ratings jsonb not null default '{}',
  final_standings jsonb,
  check (ends_at is null or ends_at > starts_at),
  check ((closed_at is null) = (final_standings is null))
);
alter table private.seasons enable row level security;
revoke all on private.seasons from public, anon, authenticated;

-- The first season owns results already on the ladder. Each end is exclusive.
insert into private.seasons(name, starts_at, ends_at)
values
  ('Fall 2026', '-infinity', timestamp '2026-12-14 00:00' at time zone 'America/Chicago'),
  ('Winter 2027', timestamp '2026-12-14 00:00' at time zone 'America/Chicago',
                  timestamp '2027-03-23 00:00' at time zone 'America/Chicago'),
  ('Spring 2027', timestamp '2027-03-23 00:00' at time zone 'America/Chicago', null);

create function private.current_season_id() returns integer
language sql stable set search_path='' as $$
  select id from private.seasons where closed_at is null order by starts_at limit 1
$$;
revoke all on function private.current_season_id() from public, anon, authenticated;

alter table private.matches add column season_id integer references private.seasons(id);
update private.matches m set season_id=(
  select id from private.seasons where starts_at<=m.created order by starts_at desc limit 1
) where m.season_id is null;
alter table private.matches alter column season_id set not null;
alter table private.matches alter column season_id set default private.current_season_id();
create index matches_season_status_created_idx on private.matches(season_id,status,created desc,id);

create view private.current_matches with (security_invoker=true) as
  select * from private.matches where season_id=private.current_season_id();
revoke all on private.current_matches from public, anon, authenticated;

create function private.season_standings() returns jsonb
language sql stable set search_path='' as $$
  with player_ladders as (
    select m.id,m.name,ladder.mode,ladder.rating,ladder.wins,ladder.losses
    from private.members m
    cross join lateral (values
      ('overall',m.rating,m.wins,m.losses),
      ('singles',(m.format_stats->'singles'->>'rating')::double precision,
                 (m.format_stats->'singles'->>'wins')::int,(m.format_stats->'singles'->>'losses')::int),
      ('doubles',(m.format_stats->'doubles'->>'rating')::double precision,
                 (m.format_stats->'doubles'->>'wins')::int,(m.format_stats->'doubles'->>'losses')::int)
    ) ladder(mode,rating,wins,losses)
    where m.active and ladder.wins+ladder.losses>0
  ), ranked as (
    select *,row_number() over(partition by mode order by rating desc,name,id) as rank
    from player_ladders
  )
  select jsonb_build_object('overall','[]'::jsonb,'singles','[]'::jsonb,'doubles','[]'::jsonb)
    || coalesce(jsonb_object_agg(mode,standings),'{}')
  from (
    select mode,jsonb_agg(to_jsonb(ranked)-'mode' order by rank) standings
    from ranked group by mode
  ) ladders
$$;
revoke all on function private.season_standings() from public, anon, authenticated;

create function private.advance_seasons(as_of timestamptz) returns integer
language plpgsql set search_path='' as $$
declare season private.seasons%rowtype; next_id integer; seeds jsonb;
begin
  select * into strict season from private.seasons where id=private.current_season_id();
  if season.ends_at is null or as_of<season.ends_at then return season.id; end if;

  -- Share the match write lock so no result can land during a rollover.
  perform pg_advisory_xact_lock(84201935);
  loop
    select * into strict season from private.seasons where id=private.current_season_id();
    if season.ends_at is null or as_of<season.ends_at then return season.id; end if;
    select id into next_id from private.seasons where starts_at=season.ends_at and closed_at is null;
    if next_id is null then raise exception 'The next quarter has not been scheduled.'; end if;

    select coalesce(jsonb_object_agg(id::text,jsonb_build_object(
      'overall',1000+(rating-1000)/2,
      'singles',1000+(coalesce((format_stats->'singles'->>'rating')::double precision,1000)-1000)/2,
      'doubles',1000+(coalesce((format_stats->'doubles'->>'rating')::double precision,1000)-1000)/2
    )),'{}') into seeds from private.members;

    update private.seasons set final_standings=private.season_standings(),closed_at=season.ends_at
      where id=season.id;
    update private.seasons set starting_ratings=seeds where id=next_id;
    perform private.recalculate();
  end loop;
end;
$$;
revoke all on function private.advance_seasons(timestamptz) from public, anon, authenticated;

create function private.season_overview() returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'current',(select jsonb_build_object('id',id,'name',name,'ends_at',ends_at)
               from private.seasons where id=private.current_season_id()),
    'past',coalesce((select jsonb_agg(jsonb_build_object(
      'id',id,'name',name,'closed_at',closed_at,'standings',final_standings
    ) order by starts_at desc) from private.seasons where closed_at is not null),'[]')
  )
$$;
revoke all on function private.season_overview() from public, anon, authenticated;


create or replace function private.recalculate() returns void
language plpgsql security definer set search_path='' as $$
declare g private.matches%rowtype; mode text; format text; winners uuid[]; losers uuid[];
 player_id uuid; player_rating double precision; a double precision; b double precision;
 change double precision; step double precision; won boolean; snapshot jsonb; results jsonb;
 season integer; seeds jsonb;
begin
 perform pg_advisory_xact_lock(84201935);
 season:=private.current_season_id();
 select starting_ratings into seeds from private.seasons where id=season;
 update private.members m set
  rating=coalesce((seeds->m.id::text->>'overall')::double precision,1000),wins=0,losses=0,delta=0,
  format_stats=case when seeds ? m.id::text then jsonb_build_object(
    'singles',jsonb_build_object('rating',seeds->m.id::text->'singles','wins',0,'losses',0,'delta',0),
    'doubles',jsonb_build_object('rating',seeds->m.id::text->'doubles','wins',0,'losses',0,'delta',0)
  ) else '{}'::jsonb end
 where m.id is not null;
 update private.matches set delta=null,winner_after=null,loser_after=null,ladder_results=null where season_id=season;
 for g in select * from private.matches where season_id=season and status='confirmed' order by confirmation_order,id loop
  winners:=array_remove(array[g.winner,g.winner_partner],null);
  losers:=array_remove(array[g.loser,g.loser_partner],null);
  format:=case when g.winner_partner is null then 'singles' else 'doubles' end;
  results:='{}';
  foreach mode in array array['overall',format] loop
   select avg(case when mode='overall' then rating else coalesce((format_stats->mode->>'rating')::double precision,1000) end)
    into a from private.members where id=any(winners);
   select avg(case when mode='overall' then rating else coalesce((format_stats->mode->>'rating')::double precision,1000) end)
    into b from private.members where id=any(losers);
   change:=private.elo_change(a,b,case when mode='overall' and format='doubles' then 16 else 32 end);
   snapshot:='{}';
   foreach player_id in array winners||losers loop
    won:=player_id=any(winners);
    step:=case when won then change else -change end;
    if mode='overall' then
      update private.members set rating=rating+step,wins=wins+won::int,losses=losses+(not won)::int,delta=step
       where id=player_id returning rating into player_rating;
    else
      update private.members set format_stats=jsonb_set(format_stats,array[mode],jsonb_build_object(
        'rating',coalesce((format_stats->mode->>'rating')::double precision,1000)+step,
        'wins',coalesce((format_stats->mode->>'wins')::int,0)+won::int,
        'losses',coalesce((format_stats->mode->>'losses')::int,0)+(not won)::int,'delta',step))
       where id=player_id returning (format_stats->mode->>'rating')::double precision into player_rating;
    end if;
    snapshot:=snapshot||jsonb_build_object(player_id::text,jsonb_build_object('rating',player_rating,'delta',step));
   end loop;
   results:=results||jsonb_build_object(mode,snapshot);
  end loop;
  update private.matches set ladder_results=results,
    delta=(results->'overall'->g.winner::text->>'delta')::double precision,
    winner_after=(results->'overall'->g.winner::text->>'rating')::double precision,
    loser_after=(results->'overall'->g.loser::text->>'rating')::double precision where id=g.id;
 end loop;
end; $$;

create or replace function private.perform_action(me uuid,uid uuid,is_admin boolean,params jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare action text:=params->>'action'; target uuid; a uuid; b uuid; ap uuid; bp uuid; participants uuid[]; nm text; member_email text; g private.matches%rowtype; new_note text; new_date timestamptz; season integer; recorded_at timestamptz;
begin
  perform pg_advisory_xact_lock(84201935);
  recorded_at:=clock_timestamp();
  season:=private.advance_seasons(recorded_at);
  if action='add' then
    if not is_admin then raise exception 'Admin access required.' using errcode='42501'; end if;
    nm:=btrim(params->>'name'); member_email:=nullif(lower(btrim(params->>'email')),'');
    if nm is null or length(nm) not between 1 and 60 or nm !~ '[[:space:]]' then raise exception 'Enter a first and last name (60 characters maximum).'; end if;
    nm:=regexp_replace(nm,'[[:space:]]+',' ','g');
    if member_email is not null and member_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Enter a valid email.'; end if;
    if exists(select 1 from private.members where email=member_email) then raise exception 'That email is already assigned to a member.'; end if;
    insert into private.members(name,email) values(nm,member_email) returning id into target;
  elsif action='edit' then
    if not is_admin then raise exception 'Admin access required.' using errcode='42501'; end if;
    target:=(params->>'id')::uuid;
    if jsonb_typeof(params->'active') is distinct from 'boolean' then raise exception 'Active must be true or false.'; end if;
    update private.members set active=(params->>'active')::boolean where id=target;
    if not found then raise exception 'Member not found.'; end if;
    if not (params->>'active')::boolean then delete from private.member_sessions where member_id=target; end if;
  elsif action='submit' then
    target:=(params->>'id')::uuid; a:=(params->>'winner')::uuid; b:=(params->>'loser')::uuid;
    ap:=(params->>'winner_partner')::uuid; bp:=(params->>'loser_partner')::uuid;
    if target is null or (ap is null)<>(bp is null) then raise exception 'Select both teammates for doubles.'; end if;
    participants:=array_remove(array[a,b,ap,bp],null);
    if cardinality(participants)<>(case when ap is null then 2 else 4 end)
      or (select count(*) from private.members where id=any(participants) and active)<>cardinality(participants) then
      raise exception 'Select different active players for each slot.';
    end if;
    if not is_admin and (me is null or not(me=any(participants))) then raise exception 'You can only submit your own games.' using errcode='42501'; end if;
    if length(coalesce(params->>'note',''))>240 then raise exception 'Notes must be 240 characters or fewer.'; end if;
    select * into g from private.matches where id=target;
    if found then
      if ((uid is not null and g.submitted_by=uid) or (uid is null and g.submitted_by is null and g.submitter=me)) and g.winner=a and g.loser=b and g.winner_partner is not distinct from ap and g.loser_partner is not distinct from bp and g.note=coalesce(params->>'note','') then return jsonb_build_object('ok',true); end if;
      raise exception 'Match ID already used.';
    end if;
    insert into private.matches(id,winner,loser,winner_partner,loser_partner,submitter,submitted_by,note,status,created,played_at,confirmed,confirmation_order,season_id)
      values(target,a,b,ap,bp,me,uid,coalesce(params->>'note',''),'confirmed',recorded_at,recorded_at,recorded_at,nextval('private.confirmation_order'),season);
    perform private.recalculate();
  elsif action='edit_result' then
    if not is_admin then raise exception 'Admin access required.' using errcode='42501'; end if;
    target:=(params->>'id')::uuid;
    select * into g from private.matches where id=target for update;
    if not found then raise exception 'Game not found.'; end if;
    if g.season_id<>season then raise exception 'This result belongs to a closed quarter.'; end if;
    a:=coalesce((params->>'winner')::uuid,g.winner); b:=coalesce((params->>'loser')::uuid,g.loser);
    if g.winner_partner is null then
      if params->>'winner_partner' is not null or params->>'loser_partner' is not null then raise exception 'The match format cannot change.'; end if;
      if a=b then raise exception 'Select two different players.'; end if;
      ap:=null; bp:=null;
    else
      ap:=coalesce((params->>'winner_partner')::uuid,g.winner_partner);
      bp:=coalesce((params->>'loser_partner')::uuid,g.loser_partner);
    end if;
    participants:=array_remove(array[a,b,ap,bp],null);
    if (select count(distinct id) from unnest(participants) u(id))<>cardinality(participants) then
      raise exception 'Select four different players.';
    end if;
    if (select count(*) from private.members where id=any(participants)
      and (active or id in(g.winner,g.loser,g.winner_partner,g.loser_partner)))<>cardinality(participants) then
      raise exception 'Select active players or keep the original players.';
    end if;
    new_note:=case when params ? 'note' then coalesce(params->>'note','') else g.note end;
    if length(new_note)>240 then raise exception 'Notes must be 240 characters or fewer.'; end if;
    begin new_date:=coalesce(nullif(params->>'played_at','')::timestamptz,g.played_at);
    exception when invalid_datetime_format or datetime_field_overflow then raise exception 'Enter a valid match date.'; end;
    if not isfinite(new_date) or new_date>clock_timestamp()+interval '5 minutes' then raise exception 'The match date cannot be in the future.'; end if;
    update private.matches set winner=a,loser=b,winner_partner=ap,loser_partner=bp,note=new_note,played_at=new_date where id=target;
    perform private.recalculate();
    insert into private.result_edits(match_id,actor,before_result,after_result)
      select target,uid,to_jsonb(g),to_jsonb(m) from private.matches m where id=target;
  elsif action in ('dispute','resolve','void','unvoid') then
    target:=(params->>'id')::uuid;
    select * into g from private.matches where id=target for update;
    if not found then raise exception 'Game not found.'; end if;
    if g.season_id<>season then raise exception 'This result belongs to a closed quarter.'; end if;
    if action='void' then
      if not is_admin then raise exception 'Admin access required.' using errcode='42501'; end if;
      if g.status='void' then raise exception 'This result has already been voided.'; end if;
      update private.matches set status_before_void=g.status,status='void' where id=target;
    elsif action='unvoid' then
      if not is_admin then raise exception 'Admin access required.' using errcode='42501'; end if;
      if g.status<>'void' then raise exception 'This result is not voided.'; end if;
      update private.matches set status=case when g.status_before_void='disputed' then 'disputed' else 'confirmed' end,status_before_void=null,
        confirmed=coalesce(g.confirmed,clock_timestamp()),confirmation_order=coalesce(g.confirmation_order,nextval('private.confirmation_order')) where id=target;
    elsif action='resolve' then
      if not is_admin then raise exception 'Admin access required.' using errcode='42501'; end if;
      if g.status<>'disputed' then raise exception 'This result is not disputed.'; end if;
      update private.matches set status='confirmed',confirmed=coalesce(g.confirmed,clock_timestamp()),
        confirmation_order=coalesce(g.confirmation_order,nextval('private.confirmation_order')) where id=target;
    else
      if not is_admin and (me is null or not(me=any(array_remove(array[g.winner,g.loser,g.winner_partner,g.loser_partner],null)))) then raise exception 'Only a player in this game or an admin can dispute it.' using errcode='42501'; end if;
      if g.status<>'confirmed' then raise exception 'Only recorded results can be disputed.'; end if;
      update private.matches set status='disputed' where id=target;
    end if;
    perform private.recalculate();
  else raise exception 'Unknown action.';
  end if;
  insert into private.audit(actor,member_actor,action,target) values(uid,me,action,target);
  return jsonb_build_object('ok',true);
exception when unique_violation then raise exception 'An active member with that name or email already exists.';
end; $$;

create or replace function private.ladder_rankings_at(cutoff timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare seeds jsonb; season_start timestamptz; ratings jsonb; sheet jsonb; mode text; format text; g record; a double precision; b double precision;
 change double precision; result jsonb:='{}'; ranked_list jsonb; player_id uuid; winners uuid[]; losers uuid[];
begin
 select starts_at,starting_ratings into season_start,seeds
 from private.seasons where id=private.current_season_id();
 if cutoff<season_start then
  return jsonb_build_object('overall','[]'::jsonb,'singles','[]'::jsonb,'doubles','[]'::jsonb);
 end if;
 ratings:='{}';
 foreach mode in array array['overall','singles','doubles'] loop
  select coalesce(jsonb_object_agg(id::text,coalesce(seeds->id::text->mode,'1000'::jsonb)),'{}') into sheet
  from private.members;
  ratings:=jsonb_set(ratings,array[mode],sheet);
 end loop;
 for g in
  select m.* from (
   select original.id,
    case when edit.before_result is null then original.winner else (edit.before_result->>'winner')::uuid end winner,
    case when edit.before_result is null then original.loser else (edit.before_result->>'loser')::uuid end loser,
    case when edit.before_result is null then original.winner_partner else (edit.before_result->>'winner_partner')::uuid end winner_partner,
    case when edit.before_result is null then original.loser_partner else (edit.before_result->>'loser_partner')::uuid end loser_partner,
    case when edit.before_result is null then original.confirmed else (edit.before_result->>'confirmed')::timestamptz end confirmed,
    case when edit.before_result is null then original.confirmation_order else (edit.before_result->>'confirmation_order')::bigint end confirmation_order
   from private.current_matches original
   left join lateral (select before_result from private.result_edits where match_id=original.id and edited_at>cutoff order by edited_at,id limit 1) edit on true
  ) m
  left join lateral (select action from private.audit where target=m.id and created<=cutoff
    and action in ('submit','confirm','auto_record','dispute','resolve','void','unvoid') order by created desc,id desc limit 1) last_action on true
  left join lateral (select action from private.audit where target=m.id and created<=cutoff
    and action in ('submit','confirm','auto_record','dispute','resolve') order by created desc,id desc limit 1) base_action on true
  where m.confirmed<=cutoff and m.confirmation_order is not null
   and case when last_action.action='unvoid' then base_action.action in ('submit','confirm','auto_record','resolve')
     when last_action.action is null then true else last_action.action in ('submit','confirm','auto_record','resolve') end
  order by m.confirmation_order,m.id
 loop
  winners:=array_remove(array[g.winner,g.winner_partner],null);
  losers:=array_remove(array[g.loser,g.loser_partner],null);
  format:=case when g.winner_partner is null then 'singles' else 'doubles' end;
  foreach mode in array array['overall',format] loop
   sheet:=ratings->mode;
   select avg((sheet->>id::text)::double precision) into a from unnest(winners) u(id);
   select avg((sheet->>id::text)::double precision) into b from unnest(losers) u(id);
   change:=private.elo_change(a,b,case when mode='overall' and format='doubles' then 16 else 32 end);
   foreach player_id in array winners||losers loop
    sheet:=jsonb_set(sheet,array[player_id::text],to_jsonb((sheet->>player_id::text)::double precision+
      case when player_id=any(winners) then change else -change end));
   end loop;
   ratings:=jsonb_set(ratings,array[mode],sheet);
  end loop;
 end loop;
 foreach mode in array array['overall','singles','doubles'] loop
  sheet:=ratings->mode;
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'rank',rank,'rating',rating) order by rank),'[]') into ranked_list from (
   select id,(sheet->>id::text)::double precision rating,row_number() over(order by (sheet->>id::text)::double precision desc,name,id) rank
   from private.members where active and joined_at<=cutoff
  ) ranked;
  result:=result||jsonb_build_object(mode,ranked_list);
 end loop;
 return result;
end; $$;

create or replace view private.rated_participation with (security_invoker=true) as
 select g.id,g.winner,g.loser,g.winner_partner,g.loser_partner,g.created,g.played_at,g.confirmed,g.confirmation_order,g.note,g.ladder_results,
  sides.person,sides.won,sides.opponents,case when g.winner_partner is null then 'singles' else 'doubles' end as format
 from private.current_matches g
 cross join lateral (values
  (g.winner,true,array_remove(array[g.loser,g.loser_partner],null)),
  (g.winner_partner,true,array_remove(array[g.loser,g.loser_partner],null)),
  (g.loser,false,array_remove(array[g.winner,g.winner_partner],null)),
  (g.loser_partner,false,array_remove(array[g.winner,g.winner_partner],null))
 ) sides(person,won,opponents)
 where g.status='confirmed' and sides.person is not null;


create or replace function private.summary_data(session_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare context jsonb; players jsonb; games jsonb; totals jsonb; revision text; by_format jsonb; recent_by_format jsonb; day jsonb; week jsonb; month jsonb; seeds jsonb;
begin
 context:=private.read_context(session_token);
 select starting_ratings into seeds from private.seasons where id=private.current_season_id();
 day:=private.ladder_rankings_at(now()-interval '24 hours');
 week:=private.ladder_rankings_at(now()-interval '7 days');
 month:=private.ladder_rankings_at(now()-interval '30 days');
 select private.current_season_id()::text||':'||coalesce(max(id),0)::text into revision from private.audit;
 select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'name',m.name,'email',case when (context->>'admin')::boolean then m.email else null end,
  'active',m.active,'starting_rating',coalesce((seeds->m.id::text->>'overall')::double precision,1000),'format_stats',m.format_stats,'rating',m.rating,'wins',m.wins,'losses',m.losses,'delta',m.delta) order by m.rating desc,m.name,m.id),'[]'::jsonb) into players from private.members m;
 select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'winner',g.winner,'loser',g.loser,'winner_partner',g.winner_partner,'loser_partner',g.loser_partner,'submitter',g.submitter,'status',g.status,'created',g.created,'played_at',g.played_at,'confirmed',g.confirmed,'note',g.note,'delta',g.delta,'overall_delta',g.delta,'doubles_delta',g.ladder_results->'doubles'->g.winner::text->'delta') order by g.created desc,g.id),'[]'::jsonb) into games
 from (select * from private.current_matches where status in ('disputed','void') union all (select * from private.current_matches where status='confirmed' order by created desc,id limit 3)) g;
 select jsonb_build_object('recorded',count(*) filter(where status='confirmed'),'disputed',count(*) filter(where status='disputed'),'voided',count(*) filter(where status='void')) into totals from private.current_matches;
 select jsonb_build_object('singles',count(*) filter(where winner_partner is null),'doubles',count(*) filter(where winner_partner is not null))
  into by_format from private.current_matches where status='confirmed';
 select jsonb_object_agg(mode,recent) into recent_by_format from (
  select mode,(select coalesce(jsonb_agg(jsonb_build_object(
    'id',g.id,'winner',g.winner,'loser',g.loser,'winner_partner',g.winner_partner,'loser_partner',g.loser_partner,
    'status',g.status,'created',g.created,'played_at',g.played_at,'note',g.note,
    'delta',g.ladder_results->mode->g.winner::text->'delta','overall_delta',g.delta,'doubles_delta',g.ladder_results->'doubles'->g.winner::text->'delta') order by g.created desc,g.id),'[]')
   from (select * from private.current_matches where status='confirmed' and (winner_partner is not null)=(mode='doubles') order by created desc,id limit 3) g) recent
  from (values('singles'),('doubles')) modes(mode)
 ) formats;
 return context||jsonb_build_object('players',players,'matches',games,'match_counts',totals,'revision',revision,
  'pin_required',not(context->>'admin')::boolean and exists(select 1 from private.members where id=(context->>'me')::uuid and pin_hash is null),
  'doubles_enabled',true,'seasons',private.season_overview(),'format_match_counts',by_format,'format_recent_matches',recent_by_format,
  'rank_baselines',jsonb_build_object('day',day->'overall','week',week->'overall','month',month->'overall'),
  'format_baselines',jsonb_build_object(
    'singles',jsonb_build_object('day',day->'singles','week',week->'singles','month',month->'singles'),
    'doubles',jsonb_build_object('day',day->'doubles','week',week->'doubles','month',month->'doubles')));
end; $$;

create or replace function private.history_page(session_token text,params jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare total integer; requested integer:=coalesce((params->>'page')::integer,1); actual integer; games jsonb; em text;
begin
 if session_token is not null then perform private.resolve_member(session_token);
 else
  select lower(email) into em from auth.users where id=auth.uid() and email_confirmed_at is not null;
  if em is null or (not exists(select 1 from private.admins where user_id=auth.uid()) and not exists(select 1 from private.members where email=em and active)) then raise exception 'Please sign in to continue.' using errcode='42501'; end if;
 end if;
 if requested<1 then raise exception 'Page must be at least 1.'; end if;
 select count(*) into total from private.current_matches where status='confirmed';
 actual:=least(requested,greatest(1,(total+9)/10));
 select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'winner',g.winner,'loser',g.loser,'winner_partner',g.winner_partner,'loser_partner',g.loser_partner,'submitter',g.submitter,'status',g.status,'created',g.created,'played_at',g.played_at,'confirmed',g.confirmed,'note',g.note,'delta',g.delta,'overall_delta',g.delta,'doubles_delta',g.ladder_results->'doubles'->g.winner::text->'delta') order by g.created desc,g.id),'[]'::jsonb) into games
 from (select * from private.current_matches where status='confirmed' order by created desc,id limit 10 offset (actual-1)*10) g;
 return jsonb_build_object('matches',games,'total',total,'page',actual,'page_size',10);
end; $$;

create or replace function private.house_data(me uuid,is_admin boolean,em text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare players jsonb; games jsonb; totals jsonb; h2h jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',m.id,'name',m.name,'email',case when is_admin then m.email else null end,
    'active',m.active,'rating',m.rating,'wins',m.wins,'losses',m.losses,'delta',m.delta,
    'history',(select coalesce(jsonb_agg(jsonb_build_object('id',g.id,
      'rating',case when g.winner=m.id then g.winner_after else g.loser_after end,
      'confirmed',g.confirmed,'delta',case when g.winner=m.id then g.delta else -g.delta end) order by g.confirmation_order),'[]'::jsonb)
      from private.current_matches g where g.status='confirmed' and m.id in(g.winner,g.loser))
  ) order by m.rating desc,m.name,m.id),'[]'::jsonb) into players from private.members m;
  select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'winner',g.winner,'loser',g.loser,'winner_partner',g.winner_partner,'loser_partner',g.loser_partner,
    'submitter',g.submitter,'status',g.status,'created',g.created,'played_at',g.played_at,'confirmed',g.confirmed,'note',g.note,'delta',g.delta)
    order by g.created desc,g.id),'[]'::jsonb) into games from (select * from private.current_matches where status in ('disputed','void')
    union all (select * from private.current_matches where status='confirmed' order by created desc,id limit 3)) g;
  select jsonb_build_object('recorded',count(*) filter(where status='confirmed'),'disputed',count(*) filter(where status='disputed'),'voided',count(*) filter(where status='void')) into totals from private.current_matches;
  select coalesce(jsonb_agg(jsonb_build_object('winner',winner,'loser',loser,'wins',wins)),'[]'::jsonb) into h2h from (select winner,loser,count(*) wins from private.current_matches where status='confirmed' group by winner,loser) results;
  return jsonb_build_object('admin',is_admin,'me',me,'email',em,'players',players,'matches',games,'match_counts',totals,'head_to_head',h2h,
    'pin_required',not is_admin and exists(select 1 from private.members where id=me and pin_hash is null),
    'rank_baselines',jsonb_build_object('day',private.rankings_at(now()-interval '24 hours'),'week',private.rankings_at(now()-interval '7 days'),'month',private.rankings_at(now()-interval '30 days')));
end; $$;

create or replace function private.dashboard_data(session_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare context jsonb; me uuid; games jsonb; favorite jsonb; current_win boolean; count_streak integer:=0; entry record;
begin
 context:=private.read_context(session_token); me:=(context->>'me')::uuid;
 if me is null then raise exception 'This account has no linked player.' using errcode='42501'; end if;
 for entry in select won from private.rated_participation where person=me order by confirmation_order desc,id desc loop
  if current_win is null then current_win:=entry.won; end if;
  exit when entry.won<>current_win;
  count_streak:=count_streak+1;
 end loop;
 select jsonb_build_object('id',m.id,'name',m.name,'games',r.games,'wins',r.wins,'losses',r.losses) into favorite
 from (select opponent,count(*) games,count(*) filter(where won) wins,count(*) filter(where not won) losses
  from private.rated_participation cross join lateral unnest(opponents) o(opponent) where person=me group by opponent) r join private.members m on m.id=r.opponent order by r.games desc,m.name,m.id limit 1;
 select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'winner',g.winner,'loser',g.loser,'winner_partner',g.winner_partner,'loser_partner',g.loser_partner,'submitter',g.submitter,'status',g.status,'created',g.created,'played_at',g.played_at,'confirmed',g.confirmed,'note',g.note,'delta',g.delta,'overall_delta',g.delta,'doubles_delta',g.ladder_results->'doubles'->g.winner::text->'delta') order by g.confirmation_order desc,g.id desc),'[]'::jsonb) into games
 from (select * from private.current_matches where status='confirmed' and me in(winner,loser,winner_partner,loser_partner) order by confirmation_order desc,id desc limit 10) g;
 return jsonb_build_object('me',me,'streak',jsonb_build_object('type',case when current_win is null then 'none' when current_win then 'win' else 'loss' end,'count',count_streak),'most_played_opponent',favorite,'recent_matches',games);
end; $$;

create or replace function private.player_profile_data(session_token text,params jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare context jsonb; person_id uuid:=(params->>'player_id')::uuid; p private.members%rowtype; chart_range text:=coalesce(params->>'chart_range','recent');
 mode text:=private.ladder_mode(params); total integer; starting_game integer; starting_rating double precision:=1000; points jsonb; h2h jsonb; matchup jsonb; me uuid; stats jsonb; partners jsonb;
begin
 context:=private.read_context(session_token); me:=(context->>'me')::uuid;
 select * into p from private.members where id=person_id;
 if not found then raise exception 'Player not found.'; end if;
 select coalesce((starting_ratings->person_id::text->>mode)::double precision,1000) into starting_rating
 from private.seasons where id=private.current_season_id();
 if chart_range not in ('recent','all') then raise exception 'Choose recent or all-time history.'; end if;
 stats:=case when mode='overall' then jsonb_build_object('rating',p.rating,'wins',p.wins,'losses',p.losses,'delta',p.delta)
  else coalesce(p.format_stats->mode,'{"rating":1000,"wins":0,"losses":0,"delta":0}') end;
 select count(*) into total from private.rated_participation where person=person_id and (mode='overall' or format=mode);
 starting_game:=case when chart_range='recent' then greatest(0,total-50) else 0 end;
 if starting_game>0 then
  select (ladder_results->mode->person_id::text->>'rating')::double precision into starting_rating from private.rated_participation
   where person=person_id and (mode='overall' or format=mode) order by confirmation_order desc,id desc offset 50 limit 1;
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'rating',g.ladder_results->mode->person_id::text->'rating',
  'delta',g.ladder_results->mode->person_id::text->'delta','confirmed',g.confirmed) order by g.confirmation_order,g.id),'[]') into points
 from (select * from private.rated_participation where person=person_id and (mode='overall' or format=mode)
  order by confirmation_order desc,id desc limit case when chart_range='recent' then 50 else null end) g;
 select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'name',m.name,'wins',r.wins,'losses',r.losses) order by m.name,m.id),'[]') into h2h
 from (select opponent,count(*) filter(where won) wins,count(*) filter(where not won) losses
  from private.rated_participation cross join lateral unnest(opponents) o(opponent)
  where person=person_id and (mode='overall' or format=mode) group by opponent) r join private.members m on m.id=r.opponent;
 if me is not null and me<>person_id then
  select jsonb_build_object('wins',count(*) filter(where won),'losses',count(*) filter(where not won)) into matchup
   from private.rated_participation where person=me and person_id=any(opponents) and (mode='overall' or format=mode);
 end if;
 if mode='doubles' then
  select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'name',m.name,'wins',r.wins,'losses',r.losses)
    order by r.wins+r.losses desc,m.name,m.id),'[]') into partners
  from (
   select case when person=winner then winner_partner when person=winner_partner then winner
               when person=loser then loser_partner else loser end as teammate,
    count(*) filter(where won) wins,count(*) filter(where not won) losses
   from private.rated_participation where person=person_id and format='doubles'
   group by teammate
  ) r join private.members m on m.id=r.teammate;
 end if;
 return jsonb_build_object('player',jsonb_build_object('id',p.id,'name',p.name,'active',p.active)||stats,
  'chart',jsonb_build_object('range',chart_range,'history',points,'starting_rating',starting_rating,'start_game',starting_game,'total_games',total),
  'head_to_head',h2h,'your_head_to_head',matchup,'results',private.player_results_data(session_token,params||jsonb_build_object('page',1)))
  || case when mode='doubles' then jsonb_build_object('partners',partners) else '{}'::jsonb end;
end; $$;

create or replace function private.guarded_rpc(route text,token text default null,params jsonb default null,first_name text default null,last_name text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare retry integer; actor text; budget text; ceiling integer;
begin
  -- This shared ceiling also bounds unknown names, invalid tokens, and sessions rotated by callers.
  retry:=private.take_rpc_budget('api-global','all',1200,60);
  if retry>0 then return private.rpc_failure('Too many requests. Try again in '||retry||' seconds.','RATE_LIMITED',retry); end if;

  if route='name_sign_in' then
    retry:=private.take_rpc_budget('login-global','all',300,60);
    if retry=0 then
      actor:=lower(regexp_replace(btrim(coalesce(first_name,'')||' '||coalesce(last_name,'')),'[[:space:]]+',' ','g'));
      retry:=private.take_rpc_budget('login-name',actor,6,60);
      if retry=0 then retry:=private.take_rpc_budget('login-hour',actor,30,3600); end if;
    end if;
  else
    -- Resolve identity before selecting the per-player budget. No actor/admin flag is trusted from params.
    begin
      if route in ('member_house','member_action','member_history','member_summary','member_profile','member_results','member_dashboard') then actor:=private.resolve_member(token)::text;
      else
        if auth.uid() is null then raise exception 'Please sign in to continue.' using errcode='42501'; end if;
        actor:=auth.uid()::text;
      end if;
    exception when others then return private.rpc_failure(sqlerrm,sqlstate); end;
    if route in ('member_house','get_house','member_history','admin_history','member_summary','admin_summary','member_profile','admin_profile','member_results','admin_results','member_dashboard','admin_dashboard') then budget:='read';ceiling:=120;
    elsif route='member_action' then budget:='member-write';ceiling:=30;
    else budget:='admin-write';ceiling:=60;
    end if;
    retry:=private.take_rpc_budget(budget,actor,ceiling,60);
    if retry=0 and route='member_action' and params->>'action'='change_pin' then
      retry:=private.take_rpc_budget('pin-change',actor,6,60);
      if retry=0 then retry:=private.take_rpc_budget('pin-change-hour',actor,30,3600); end if;
    end if;
    if retry=0 and route in ('member_action','house_action') and params->>'action'='submit' then
      retry:=private.take_rpc_budget('game-submit',actor,5,60);
    end if;
  end if;
  if retry>0 then return private.rpc_failure('Too many requests. Try again in '||retry||' seconds.','RATE_LIMITED',retry); end if;

  -- Catch business errors AFTER charging the budgets. A RAISE from this block rolls back only
  -- the business operation, so failed sign-ins and invalid requests still consume their budget.
  -- Setting an HTTP error response instead of raising preserves counters at transaction commit.
  begin
    if budget='read' then
      -- Validate the reader before allowing the first request to finalize a quarter.
      perform private.read_context(token);
      perform private.advance_seasons(clock_timestamp());
    end if;
    case route
      when 'name_sign_in' then return private.pin_login(first_name,last_name,params);
      when 'member_dashboard' then return private.dashboard_data(token);
      when 'admin_dashboard' then return private.dashboard_data(null);
      when 'member_summary' then return private.summary_data(token);
      when 'admin_summary' then return private.summary_data(null);
      when 'member_profile' then return private.player_profile_data(token,params);
      when 'admin_profile' then return private.player_profile_data(null,params);
      when 'member_results' then return private.player_results_data(token,params);
      when 'admin_results' then return private.player_results_data(null,params);
      when 'member_history' then return private.history_page(token,params);
      when 'admin_history' then return private.history_page(null,params);
      when 'member_house' then return private.unlimited_member_house(token);
      when 'member_action' then return private.unlimited_member_action(token,params);
      when 'get_house' then return private.unlimited_get_house();
      when 'house_action' then return private.unlimited_house_action(params);
      else raise exception 'Unknown request.';
    end case;
  exception when others then return private.rpc_failure(sqlerrm,sqlstate); end;
end; $$;

-- If deployment follows a cutoff, rebuild Fall using only the pre-cutoff results.
-- The first ladder request then closes any elapsed seasons in order.
do $$
begin
  if exists(select 1 from private.matches where season_id<>private.current_season_id()) then
    perform private.recalculate();
  end if;
end;
$$;
