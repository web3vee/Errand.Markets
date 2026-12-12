-- One-off repair, safe to re-run. Some hosted runs of `pnpm db:migrate` stored jsonb values as JSON text
-- inside a JSON string ("{\"en\":\"Wuse 2\"}") instead of JSON ({"en":"Wuse 2"}). The app reads both
-- (db/schema/json.ts); this puts the stored rows right. Run in the Supabase SQL editor.
do $$
declare r record; n int; pass int := 0; total int;
begin
  loop -- unwrap one level per pass, for values wrapped more than once
    pass := pass + 1; total := 0;
    for r in
      select c.table_name, c.column_name from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema = 'public' and c.data_type = 'jsonb'
    loop
      execute format(
        'update public.%I set %I = (%I #>> ''{}'')::jsonb where jsonb_typeof(%I) = ''string'' and left(ltrim(%I #>> ''{}''), 1) in (''{'', ''['', ''"'')',
        r.table_name, r.column_name, r.column_name, r.column_name, r.column_name);
      get diagnostics n = row_count; total := total + n;
    end loop;
    raise notice 'pass %: % values unwrapped', pass, total;
    exit when total = 0 or pass >= 4;
  end loop;
  -- Market text stored as a bare string becomes English text.
  update public.markets set name = jsonb_build_object('en', name #>> '{}') where jsonb_typeof(name) = 'string';
  update public.markets set launch_region = jsonb_build_object('en', launch_region #>> '{}') where jsonb_typeof(launch_region) = 'string';
  update public.markets set runner_id_requirement = jsonb_build_object('en', runner_id_requirement #>> '{}') where jsonb_typeof(runner_id_requirement) = 'string';
  update public.service_areas set name = jsonb_build_object('en', name #>> '{}') where jsonb_typeof(name) = 'string';
end $$;

select m.code, a.slug, jsonb_typeof(a.name) as name_type, a.name, jsonb_typeof(a.boundary) as boundary_type
from service_areas a join markets m on m.id = a.market_id order by 1, 2;
