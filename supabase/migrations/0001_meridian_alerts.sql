-- Meridian Alerts: background Web Push storage, public RPC surface and scheduler.
--
-- Idempotent: safe to run more than once. Nothing here is exposed through the
-- Data API tables: the `meridian` schema is private (not in the exposed schema
-- list, RLS on, no policies, all privileges revoked). The browser-facing
-- routes in the Next.js app reach it only through the four `public.alerts_*`
-- functions below, which validate everything again.
--
-- After applying: set meridian.config feed_url, dispatch_url, vapid_subject
-- (see docs/alerts.md), deploy the `dispatch` Edge Function, call it once.

create schema if not exists extensions;
create extension if not exists pg_cron;
create extension if not exists pg_net;

create schema if not exists meridian;
revoke all on schema meridian from public, anon, authenticated;

/* ------------------------------------------------------------------ tables */

create table if not exists meridian.subscriptions (
  id            bigint generated always as identity primary key,
  endpoint      text not null unique check (length(endpoint) <= 1000 and endpoint like 'https://%'),
  p256dh        text not null check (p256dh ~ '^[A-Za-z0-9_-]{86,88}$'),
  auth          text not null check (auth ~ '^[A-Za-z0-9_-]{22,24}$'),
  prefs         jsonb not null default '{}'::jsonb,
  tz_offset     integer not null default 0 check (tz_offset between -720 and 840),
  ua            text check (ua is null or length(ua) <= 200),
  active        boolean not null default true,
  failures      integer not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_sent_at  timestamptz,
  paused_until  timestamptz,
  last_test_at  timestamptz
);
create index if not exists subscriptions_active_idx on meridian.subscriptions (active) where active;

create table if not exists meridian.alerts (
  id            text primary key check (length(id) <= 80),
  tier          text not null check (tier in ('critical', 'breaking', 'notable')),
  score         integer not null,
  payload       jsonb not null,
  first_sent_at timestamptz,
  last_score    integer not null default 0,
  created_at    timestamptz not null default now()
);

create table if not exists meridian.deliveries (
  sub_id    bigint not null references meridian.subscriptions (id) on delete cascade,
  alert_id  text   not null references meridian.alerts (id) on delete cascade,
  sent_at   timestamptz not null default now(),
  status    text not null default 'sent',
  score     integer not null default 0,
  unique (sub_id, alert_id)
);
create index if not exists deliveries_sub_sent_idx on meridian.deliveries (sub_id, sent_at desc);
create index if not exists deliveries_sent_idx on meridian.deliveries (sent_at);

create table if not exists meridian.config (
  key   text primary key,
  value text not null
);

create table if not exists meridian.dispatch_state (
  id            integer primary key default 1 check (id = 1),
  locked_until  timestamptz,
  last_run_at   timestamptz,
  last_summary  jsonb
);

-- Row level security on, no policies: nobody but the table owner (and the
-- service/database roles that bypass RLS) can read or write.
alter table meridian.subscriptions   enable row level security;
alter table meridian.alerts          enable row level security;
alter table meridian.deliveries      enable row level security;
alter table meridian.config          enable row level security;
alter table meridian.dispatch_state  enable row level security;

revoke all on all tables    in schema meridian from public, anon, authenticated;
revoke all on all sequences in schema meridian from public, anon, authenticated;
revoke all on all functions in schema meridian from public, anon, authenticated;
alter default privileges in schema meridian revoke all on tables    from public, anon, authenticated;
alter default privileges in schema meridian revoke all on sequences from public, anon, authenticated;
alter default privileges in schema meridian revoke all on functions from public, anon, authenticated;

/* ------------------------------------------------------------- seed config */

-- feed_url, dispatch_url and vapid_subject are placeholders the operator replaces.
-- dispatch_key is random per project (two v4 UUIDs: 244 bits from the server CSPRNG).
insert into meridian.config (key, value) values
  ('feed_url',       'https://<your-site>/api/alerts'),
  ('dispatch_url',   'https://<project-ref>.supabase.co/functions/v1/dispatch'),
  ('vapid_subject',  'mailto:alerts@<your-domain>'),
  ('dispatch_key',   replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

insert into meridian.dispatch_state (id) values (1) on conflict (id) do nothing;

/* --------------------------------------------------------- input validation */

-- Allow-list of real push services. A subscription endpoint is a URL the
-- dispatcher will POST to, so anything else is refused (SSRF and abuse guard).
create or replace function meridian.valid_endpoint(p_endpoint text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_endpoint is not null
     and length(p_endpoint) <= 1000
     and lower(p_endpoint) ~ '^https://(fcm\.googleapis\.com|([a-z0-9-]+\.)+push\.services\.mozilla\.com|([a-z0-9-]+\.)+notify\.windows\.com|([a-z0-9-]+\.)*web\.push\.apple\.com)/[^[:space:]]+$';
$$;

-- Same defaults and clamps as lib/alerts/match.mjs normalizePrefs.
create or replace function meridian.clean_prefs(p jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  r        jsonb := case when pg_catalog.jsonb_typeof(p) = 'object' then p else '{}'::jsonb end;
  q        jsonb := case when pg_catalog.jsonb_typeof(r -> 'quiet') = 'object' then r -> 'quiet' else '{}'::jsonb end;
  mode     text  := coalesce(r ->> 'mode', 'balanced');
  topics   jsonb;
  cap      integer;
  tz       integer;
  paused   numeric;
  qstart   text := coalesce(q ->> 'start', '23:00');
  qend     text := coalesce(q ->> 'end', '07:00');
begin
  if mode not in ('breaking', 'balanced', 'more') then mode := 'balanced'; end if;
  if qstart !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then qstart := '23:00'; end if;
  if qend   !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then qend := '07:00'; end if;

  select coalesce(pg_catalog.jsonb_agg(t order by o), '[]'::jsonb) into topics
  from (
    select distinct on (e.value) e.value as t, e.ordinality as o
    from pg_catalog.jsonb_array_elements_text(
           case when pg_catalog.jsonb_typeof(r -> 'topics') = 'array' then r -> 'topics' else '[]'::jsonb end
         ) with ordinality as e(value, ordinality)
    where e.value ~ '^[a-z0-9-]{2,40}$'
    order by e.value, e.ordinality
    limit 12
  ) s;

  begin cap := round((r ->> 'dailyCap')::numeric)::integer; exception when others then cap := 4; end;
  begin tz := round((r ->> 'tzOffset')::numeric)::integer; exception when others then tz := 0; end;
  begin paused := (r ->> 'pausedUntil')::numeric; exception when others then paused := 0; end;

  return pg_catalog.jsonb_build_object(
    'v', 1,
    'mode', mode,
    'topics', topics,
    'quiet', pg_catalog.jsonb_build_object(
      'on', coalesce((q ->> 'on')::boolean, true),
      'start', qstart,
      'end', qend,
      'criticalBypass', coalesce((q ->> 'criticalBypass')::boolean, true)
    ),
    'dailyCap', least(8, greatest(1, coalesce(cap, 4))),
    'local', coalesce((r ->> 'local')::boolean, true),
    'pausedUntil', case when paused is not null and paused > 0 then round(paused) else 0 end,
    'tzOffset', least(840, greatest(-720, coalesce(tz, 0)))
  );
exception when others then
  return pg_catalog.jsonb_build_object('v', 1, 'mode', 'balanced', 'topics', '[]'::jsonb,
    'quiet', pg_catalog.jsonb_build_object('on', true, 'start', '23:00', 'end', '07:00', 'criticalBypass', true),
    'dailyCap', 4, 'local', true, 'pausedUntil', 0, 'tzOffset', 0);
end;
$$;

/* ------------------------------------------------------- public RPC surface */

-- The VAPID public key the browser subscribes with. Null until the dispatch
-- function has run once (it mints the keypair).
create or replace function public.alerts_vapid_public()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select c.value from meridian.config c where c.key = 'vapid_public';
$$;

create or replace function public.alerts_subscribe(
  p_endpoint text, p_p256dh text, p_auth text, p_prefs jsonb, p_ua text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prefs   jsonb;
  existing  record;
  active_n  bigint;
begin
  if not meridian.valid_endpoint(p_endpoint) then return pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid-endpoint'); end if;
  if p_p256dh is null or p_p256dh !~ '^[A-Za-z0-9_-]{86,88}$' then return pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid-key'); end if;
  if p_auth   is null or p_auth   !~ '^[A-Za-z0-9_-]{22,24}$' then return pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid-key'); end if;

  v_prefs := meridian.clean_prefs(p_prefs);

  select s.id, s.auth into existing from meridian.subscriptions s where s.endpoint = p_endpoint;
  if found then
    -- Re-subscribing an endpoint needs its auth secret; otherwise anyone who learned
    -- the URL could replace its keys.
    if existing.auth <> p_auth then return pg_catalog.jsonb_build_object('ok', false, 'error', 'forbidden'); end if;
    update meridian.subscriptions s
       set p256dh = p_p256dh, prefs = v_prefs, tz_offset = (v_prefs ->> 'tzOffset')::integer,
           ua = left(p_ua, 200), active = true, failures = 0, updated_at = pg_catalog.now(),
           paused_until = case when (v_prefs ->> 'pausedUntil')::numeric > 0 then pg_catalog.to_timestamp((v_prefs ->> 'pausedUntil')::numeric / 1000) end
     where s.id = existing.id;
    return pg_catalog.jsonb_build_object('ok', true);
  end if;

  select pg_catalog.count(*) into active_n from meridian.subscriptions s where s.active;
  if active_n >= 20000 then return pg_catalog.jsonb_build_object('ok', false, 'error', 'capacity'); end if;

  insert into meridian.subscriptions (endpoint, p256dh, auth, prefs, tz_offset, ua, paused_until)
  values (p_endpoint, p_p256dh, p_auth, v_prefs, (v_prefs ->> 'tzOffset')::integer, left(p_ua, 200),
          case when (v_prefs ->> 'pausedUntil')::numeric > 0 then pg_catalog.to_timestamp((v_prefs ->> 'pausedUntil')::numeric / 1000) end)
  on conflict (endpoint) do nothing;
  return pg_catalog.jsonb_build_object('ok', true);
end;
$$;

create or replace function public.alerts_update_prefs(p_endpoint text, p_auth text, p_prefs jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prefs jsonb;
  n     integer;
begin
  if p_endpoint is null or p_auth is null then return pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid'); end if;
  v_prefs := meridian.clean_prefs(p_prefs);
  update meridian.subscriptions s
     set prefs = v_prefs, tz_offset = (v_prefs ->> 'tzOffset')::integer, updated_at = pg_catalog.now(),
         paused_until = case when (v_prefs ->> 'pausedUntil')::numeric > 0 then pg_catalog.to_timestamp((v_prefs ->> 'pausedUntil')::numeric / 1000) end
   where s.endpoint = p_endpoint and s.auth = p_auth and s.active;
  get diagnostics n = row_count;
  if n = 0 then return pg_catalog.jsonb_build_object('ok', false, 'error', 'not-found'); end if;
  return pg_catalog.jsonb_build_object('ok', true);
end;
$$;

create or replace function public.alerts_unsubscribe(p_endpoint text, p_auth text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if p_endpoint is null or p_auth is null then return pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid'); end if;
  delete from meridian.subscriptions s where s.endpoint = p_endpoint and s.auth = p_auth;
  get diagnostics n = row_count;
  -- Idempotent for the caller: an already-removed subscription is a success.
  return pg_catalog.jsonb_build_object('ok', true, 'removed', n);
end;
$$;

-- Only the publishable (anon) role may call the public surface; nothing else.
revoke all on function public.alerts_vapid_public()                                  from public;
revoke all on function public.alerts_subscribe(text, text, text, jsonb, text)        from public;
revoke all on function public.alerts_update_prefs(text, text, jsonb)                 from public;
revoke all on function public.alerts_unsubscribe(text, text)                         from public;
grant execute on function public.alerts_vapid_public()                               to anon, authenticated;
grant execute on function public.alerts_subscribe(text, text, text, jsonb, text)     to anon, authenticated;
grant execute on function public.alerts_update_prefs(text, text, jsonb)              to anon, authenticated;
grant execute on function public.alerts_unsubscribe(text, text)                      to anon, authenticated;

/* ---------------------------------------------------------------- scheduler */

-- Calls the Edge Function every two minutes. It does nothing until dispatch_url
-- has been set to a real URL, so applying the migration first never errors.
create or replace function meridian.cron_dispatch()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  url text;
  key text;
begin
  select c.value into url from meridian.config c where c.key = 'dispatch_url';
  select c.value into key from meridian.config c where c.key = 'dispatch_key';
  if url is null or key is null or url !~ '^https://' or url ~ '[<>]' then return; end if;
  perform net.http_post(
    url := url,
    headers := pg_catalog.jsonb_build_object('Content-Type', 'application/json', 'x-dispatch-key', key),
    body := '{}'::jsonb,
    timeout_milliseconds := 25000
  );
end;
$$;
revoke all on function meridian.cron_dispatch() from public, anon, authenticated;

do $$
begin
  begin
    perform cron.unschedule('meridian-alerts-dispatch');
  exception when others then
    null; -- not scheduled yet
  end;
  perform cron.schedule('meridian-alerts-dispatch', '*/2 * * * *', 'select meridian.cron_dispatch();');
end;
$$;
