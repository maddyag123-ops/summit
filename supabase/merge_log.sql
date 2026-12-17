-- Summit: day-level saves for date-keyed logs.
-- The app sends only the dates that changed (patch) and any deleted dates (removed);
-- this merges them into the user's stored object. Runs as the calling user
-- (security invoker), so the existing row-level security rules still apply:
-- a user can only ever change their own row.
create or replace function public.merge_log(tbl text, patch jsonb, removed text[] default '{}')
returns void language plpgsql security invoker set search_path = public as $$
begin
  if tbl not in ('daily_logs', 'climb_logs') then
    raise exception 'merge_log: table % not allowed', tbl;
  end if;
  execute format(
    'insert into public.%1$I (user_id, data) values (auth.uid(), $1)
     on conflict (user_id) do update
     set data = ((coalesce(public.%1$I.data::jsonb, ''{}''::jsonb) || $1) - $2)',
    tbl) using patch, coalesce(removed, '{}');
end $$;
