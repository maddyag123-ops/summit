-- Summit: friends leaderboard. Safe to run more than once. Adds two new tables and changes no existing ones.
-- Nobody is on the board until they join. Friends see a name and the handful of scores below, nothing else.
-- The tables can't be read or written directly: everything goes through the functions.

create table if not exists public.board_members (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 24),
  code       text not null unique default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
  stats      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create table if not exists public.board_friends (
  requester  uuid not null references public.board_members(user_id) on delete cascade,
  target     uuid not null references public.board_members(user_id) on delete cascade,
  accepted   boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (requester, target),
  check (requester <> target)
);
alter table public.board_members enable row level security;
alter table public.board_friends enable row level security;
revoke all on public.board_members, public.board_friends from anon, authenticated;

-- Join, or update your own name and scores. Only known scores are kept, and only sensible numbers.
create or replace function public.board_save(p_name text, p_stats jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare clean jsonb;
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into clean
    from jsonb_each(case when jsonb_typeof(p_stats) = 'object' then p_stats else '{}'::jsonb end)
   where key in ('maxPullKg', 'warmups28', 'improvedPct', 'ridgeLevel', 'ridgeScore', 'birdsPct')
     and jsonb_typeof(value) = 'number' and (value #>> '{}')::numeric between -100 and 100000;
  insert into public.board_members (user_id, name, stats) values (auth.uid(), left(btrim(p_name), 24), clean)
  on conflict (user_id) do update set name = excluded.name, stats = excluded.stats, updated_at = now();
end $$;

-- You, your accepted friends (with scores), and requests waiting on either side (name only).
create or replace function public.board_list()
returns table (user_id uuid, name text, status text, code text, stats jsonb, updated_at timestamptz)
language sql stable security definer set search_path = public as $$
  select m.user_id, m.name, 'me', m.code, m.stats, m.updated_at from board_members m where m.user_id = auth.uid()
  union all
  select m.user_id, m.name,
         case when f.accepted then 'friend' when f.target = auth.uid() then 'incoming' else 'sent' end,
         null, case when f.accepted then m.stats end, case when f.accepted then m.updated_at end
    from board_friends f
    join board_members m on m.user_id = case when f.requester = auth.uid() then f.target else f.requester end
   where auth.uid() in (f.requester, f.target);
$$;

-- Ask to be friends using someone's code. If they already asked you, this accepts.
create or replace function public.board_add(p_code text) returns text
language plpgsql security definer set search_path = public as $$
declare other uuid;
begin
  if not exists (select 1 from board_members where user_id = auth.uid()) then raise exception 'join first'; end if;
  select user_id into other from board_members where code = upper(btrim(p_code));
  if other is null then return 'not_found'; end if;
  if other = auth.uid() then return 'self'; end if;
  update board_friends set accepted = true where requester = other and target = auth.uid();
  if found then return 'friends'; end if;
  if (select count(*) from board_friends where requester = auth.uid() and not accepted) >= 20 then return 'too_many'; end if;
  insert into board_friends (requester, target) values (auth.uid(), other) on conflict do nothing;
  return 'sent';
end $$;

-- Accept a request that was sent to you.
create or replace function public.board_accept(p_other uuid) returns void
language sql security definer set search_path = public as $$
  update board_friends set accepted = true where requester = p_other and target = auth.uid();
$$;

-- Remove a friend, decline a request, or cancel one you sent.
create or replace function public.board_remove(p_other uuid) returns void
language sql security definer set search_path = public as $$
  delete from board_friends where (requester = auth.uid() and target = p_other) or (requester = p_other and target = auth.uid());
$$;

-- Leave: deletes your scores, code and friend links.
create or replace function public.board_leave() returns void
language sql security definer set search_path = public as $$
  delete from board_members where user_id = auth.uid();
$$;

revoke all on function public.board_save(text, jsonb), public.board_list(), public.board_add(text),
  public.board_accept(uuid), public.board_remove(uuid), public.board_leave() from public, anon;
grant execute on function public.board_save(text, jsonb), public.board_list(), public.board_add(text),
  public.board_accept(uuid), public.board_remove(uuid), public.board_leave() to authenticated;
