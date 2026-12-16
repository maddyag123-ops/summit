-- Summit: admin + coach access rules. Safe to run more than once.
-- Admin (you): read-only access to every user's data and usernames.
-- Coaches: read-only access to the athletes you grant them, nothing else.
-- Everyone else: only their own data and their own username. No one can edit anyone else's data.

-- 1. Who is admin. Editable only from the Supabase dashboard / SQL editor.
create table if not exists public.admins (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.admins enable row level security;
insert into public.admins values ('2cef5ab5-49e3-43da-b1ec-02899f78264e') on conflict do nothing;

-- 2. Which coach may see which athlete. Only the admin can add or remove grants.
create table if not exists public.coach_access (
  coach_id   uuid references auth.users(id) on delete cascade,
  athlete_id uuid references auth.users(id) on delete cascade,
  granted_at timestamptz default now(),
  primary key (coach_id, athlete_id)
);
alter table public.coach_access enable row level security;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

create or replace function public.can_view(target uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin()
      or exists (select 1 from public.coach_access where coach_id = auth.uid() and athlete_id = target);
$$;

-- 'admin', 'coach' or null: tells the app whether to show the Coach tab.
create or replace function public.coach_role() returns text
language sql stable security definer set search_path = public as $$
  select case when public.is_admin() then 'admin'
              when exists (select 1 from public.coach_access where coach_id = auth.uid()) then 'coach'
              else null end;
$$;

drop policy if exists "admin manages grants" on public.coach_access;
create policy "admin manages grants" on public.coach_access for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "coach sees own grants" on public.coach_access;
create policy "coach sees own grants" on public.coach_access for select to authenticated
  using (coach_id = auth.uid());

-- 3. Read-only access to data for admin and granted coaches (SELECT only: no edits).
do $$
declare t text;
begin
  foreach t in array array['athlete_data','daily_logs','climb_logs','assessments','injury_logs','settings'] loop
    execute format('drop policy if exists "admin reads all" on public.%I', t);
    execute format('drop policy if exists "admin or coach reads" on public.%I', t);
    execute format('create policy "admin or coach reads" on public.%I for select to authenticated using (public.can_view(user_id))', t);
  end loop;
end $$;

-- 4. Usernames: replace every existing read rule on profiles so users see only their own,
--    and admin / granted coaches see their athletes. Insert and update rules are left alone.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'profiles' and cmd in ('SELECT', 'ALL') loop
    if (select cmd from pg_policies where schemaname='public' and tablename='profiles' and policyname=p.policyname) = 'ALL' then
      raise notice 'Skipping ALL policy % on profiles; check it by hand', p.policyname;
    else
      execute format('drop policy %I on public.profiles', p.policyname);
    end if;
  end loop;
end $$;
create policy "read own or permitted profiles" on public.profiles for select to authenticated
  using (id = auth.uid() or public.can_view(id));

-- To grant a coach access to an athlete later:
--   insert into public.coach_access (coach_id, athlete_id) values ('<coach uuid>', '<athlete uuid>');
-- To remove it:
--   delete from public.coach_access where coach_id = '<coach uuid>' and athlete_id = '<athlete uuid>';
