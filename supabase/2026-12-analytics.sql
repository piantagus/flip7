-- Analytics: eventos de uso anónimos + resumen que solo puede leer un admin.
-- Aplicado en producción el 2026-12-24. No toca games, players ni activity_log.

-- 1) Eventos. No guarda nombres, mails ni puntajes: solo identificadores de botones y pantallas.
create table public.analytics_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),   -- hora del servidor (para filtrar períodos)
  occurred_at timestamptz not null,                -- hora del dispositivo (para ordenar y medir duración)
  kind text not null check (kind in ('open', 'screen', 'click', 'game')),
  name text not null check (name ~ '^[a-z0-9_.]{1,40}$'),
  visit_id uuid not null,                          -- una visita (se renueva tras 30 min sin uso)
  device_id uuid not null,                         -- id al azar por navegador, no identifica a la persona
  lang text check (lang in ('es', 'en')),
  env text not null check (env in ('production', 'preview', 'dev'))
);
create index analytics_events_env_created_idx on public.analytics_events (env, created_at);

-- La app solo puede agregar filas; nadie puede leerlas, cambiarlas ni borrarlas desde el navegador.
alter table public.analytics_events enable row level security;
revoke all on public.analytics_events from public, anon, authenticated;
grant insert (occurred_at, kind, name, visit_id, device_id, lang, env)
  on public.analytics_events to anon, authenticated;
create policy "agregar_eventos" on public.analytics_events
  for insert to anon, authenticated with check (true);

-- 2) Admins. Se administra solo desde el panel de Supabase.
create table public.app_admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);
alter table public.app_admins enable row level security;
revoke all on public.app_admins from public, anon, authenticated;

-- Al momento de aplicar esto había una sola cuenta registrada: la del dueño de la app.
-- Si hubiera más de una, no agrega a nadie.
insert into public.app_admins (user_id)
select id from auth.users where (select count(*) from auth.users) = 1;

create function public.is_admin()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.app_admins where user_id = (select auth.uid()));
$$;
revoke all on function public.is_admin() from public, anon, authenticated;
grant execute on function public.is_admin() to authenticated;

-- 3) Resumen para la pantalla Analytics. El control de admin está acá adentro, no en la app.
create function public.analytics_summary(p_days integer default 30, p_env text default 'production')
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 365);
  v_result jsonb;
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  with ev as (
    select * from public.analytics_events
    where env = p_env and created_at >= now() - make_interval(days => v_days)
  ),
  scr as (
    select visit_id, name, occurred_at, id,
      lag(name) over w as prev_name,
      lead(name) over w as next_name,
      extract(epoch from lead(occurred_at) over w - occurred_at) as secs
    from ev where kind = 'screen'
    window w as (partition by visit_id order by occurred_at, id)
  ),
  visits as (
    select visit_id, min(created_at) as started_at,
      count(*) filter (where kind = 'click') as clicks
    from ev group by visit_id
  ),
  paths as (
    select visit_id, jsonb_agg(name order by occurred_at, id) as screens
    from scr group by visit_id
  )
  select jsonb_build_object(
    'users', (select jsonb_build_object(
        'registered', count(*),
        'emails', count(email),
        'confirmed', count(email_confirmed_at),
        'signed_in', count(*) filter (where last_sign_in_at >= now() - make_interval(days => v_days))
      ) from auth.users),
    'devices', (select count(distinct device_id) from ev),
    'visits', (select count(*) from visits),
    'first_event', (select min(created_at) from public.analytics_events where env = p_env),
    'games', (select jsonb_build_object(
        'started', count(*) filter (where name = 'start'),
        'finished', count(*) filter (where name = 'finish'),
        'abandoned', count(*) filter (where name = 'abandon')
      ) from ev where kind = 'game'),
    'clicks', coalesce((select jsonb_object_agg(name, n)
      from (select name, count(*) as n from ev where kind = 'click' group by name) c), '{}'::jsonb),
    -- "quick" = ida y vuelta: entró, y en menos de 10 segundos volvió a la pantalla de donde venía.
    'screens', coalesce((select jsonb_agg(to_jsonb(s) order by s.views desc, s.name)
      from (
        select name, count(*) as views,
          round((percentile_cont(0.5) within group (order by secs))::numeric) as median_secs,
          count(*) filter (where prev_name = next_name and secs < 10) as quick
        from scr group by name
      ) s), '[]'::jsonb),
    'recent', coalesce((select jsonb_agg(to_jsonb(r) order by r.started_at desc)
      from (
        select v.started_at, v.clicks, p.screens
        from visits v join paths p using (visit_id)
        order by v.started_at desc limit 10
      ) r), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;
revoke all on function public.analytics_summary(integer, text) from public, anon, authenticated;
grant execute on function public.analytics_summary(integer, text) to authenticated;
