-- Personal Dashboard schema. Run once in Supabase: SQL Editor > New query > paste > Run.
-- Every table is locked to the signed-in user by row level security.

create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null,
  area text,
  due date,
  pri boolean not null default false,
  notes text not null default '',
  done boolean not null default false,
  done_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists tasks_user_idx on public.tasks (user_id, done);

create table if not exists public.calendars (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null default 'Calendar',
  url text not null,
  color text not null default '#2e6f8e',
  enabled boolean not null default true,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.settings (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  areas jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.tasks enable row level security;
alter table public.calendars enable row level security;
alter table public.settings enable row level security;

drop policy if exists "own tasks" on public.tasks;
create policy "own tasks" on public.tasks for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "own calendars" on public.calendars;
create policy "own calendars" on public.calendars for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "own settings" on public.settings;
create policy "own settings" on public.settings for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Live sync between your laptop and phone.
do $$ begin
  alter publication supabase_realtime add table public.tasks;
exception when duplicate_object then null; end $$;

-- Personal calendar kept in Day Book (added Nov 2026).
create table if not exists public.personal_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null,
  location text not null default '',
  notes text not null default '',
  all_day boolean not null default false,
  start_date date not null,
  start_time text,
  end_time text,
  repeat_days int[],
  repeat_until date,
  skip_dates date[] not null default '{}',
  created_at timestamptz not null default now()
);
alter table public.personal_events enable row level security;
drop policy if exists "own personal events" on public.personal_events;
create policy "own personal events" on public.personal_events for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
do $$ begin
  alter publication supabase_realtime add table public.personal_events;
exception when duplicate_object then null; end $$;

-- Per-calendar switch for the missing-Unavailable check (added Nov 2026).
alter table public.calendars add column if not exists needs_blocks boolean not null default true;

-- Repeating to-dos (added Nov 2026).
alter table public.tasks add column if not exists repeat text;

-- Subscribe link for the Personal calendar (added Nov 2026).
alter table public.settings add column if not exists feed_token text unique;
create or replace function public.personal_feed(token text)
returns setof public.personal_events
language sql stable security definer set search_path = public
as $$
  select p.* from public.personal_events p
  join public.settings s on s.user_id = p.user_id
  where length(token) >= 48 and s.feed_token = token;
$$;
revoke all on function public.personal_feed(text) from public;
grant execute on function public.personal_feed(text) to anon, authenticated;

-- Dismissed missing-Unavailable warnings (added Nov 2026).
alter table public.settings add column if not exists dismissed_gaps text[] not null default '{}';

-- Inbox shortcut buttons (added Dec 2026).
alter table public.settings add column if not exists inboxes jsonb not null default '[]'::jsonb;

-- Small app preferences such as the Personal calendar color (added Dec 2026).
alter table public.settings add column if not exists prefs jsonb not null default '{}'::jsonb;

-- Prayer list (added Dec 2026).
create table if not exists public.prayers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  person text not null default '',
  request text not null,
  notes text not null default '',
  prayed_count int not null default 0,
  last_prayed_at timestamptz,
  answered boolean not null default false,
  answered_at timestamptz,
  answered_note text not null default '',
  created_at timestamptz not null default now()
);
alter table public.prayers enable row level security;
drop policy if exists "own prayers" on public.prayers;
create policy "own prayers" on public.prayers for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
do $$ begin
  alter publication supabase_realtime add table public.prayers;
exception when duplicate_object then null; end $$;

-- Client task tracker, starting with Rosamond Financial Group (added Dec 2026).
-- "client" keeps each client's list separate, so more trackers can be added later.
create table if not exists public.client_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  client text not null default 'rfg',
  title text not null,
  status text not null default 'todo' check (status in ('todo', 'doing', 'waiting', 'done')),
  priority smallint not null default 3 check (priority between 1 and 4),
  due date,
  category text not null default '',
  requested_by text not null default '',
  owner text not null default '',
  notes text not null default '',
  checklist jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  done_at timestamptz
);
-- Portfolio ID and Account ID references (added Dec 2026).
alter table public.client_tasks add column if not exists pid text not null default '';
alter table public.client_tasks add column if not exists aid text not null default '';
-- Who each task is assigned to (added Dec 2026).
alter table public.client_tasks add column if not exists assignees text[] not null default '{}';
create index if not exists client_tasks_user_client on public.client_tasks (user_id, client);
alter table public.client_tasks enable row level security;
drop policy if exists "own client tasks" on public.client_tasks;
create policy "own client tasks" on public.client_tasks for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
do $$ begin
  alter publication supabase_realtime add table public.client_tasks;
exception when duplicate_object then null; end $$;

-- Health tracker (added Dec 2026): one weight per day, and blood pressure readings.
-- Goal weights are kept in settings.prefs (health.goals).
create table if not exists public.health_weights (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  day date not null,
  lbs numeric(5,1) not null check (lbs > 0 and lbs < 1500),
  note text not null default '',
  created_at timestamptz not null default now(),
  unique (user_id, day)
);
create table if not exists public.health_bp (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  taken_at timestamptz not null default now(),
  systolic smallint not null check (systolic between 40 and 300),
  diastolic smallint not null check (diastolic between 20 and 200),
  pulse smallint check (pulse between 20 and 250),
  note text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists health_bp_user_time on public.health_bp (user_id, taken_at);
alter table public.health_weights enable row level security;
alter table public.health_bp enable row level security;
drop policy if exists "own weights" on public.health_weights;
create policy "own weights" on public.health_weights for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "own bp" on public.health_bp;
create policy "own bp" on public.health_bp for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
do $$ begin
  alter publication supabase_realtime add table public.health_weights;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.health_bp;
exception when duplicate_object then null; end $$;
