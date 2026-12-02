-- 桌面灵动岛（desk.html + Mac 胶囊）的数据：邮件待办 / 会议 / 手动待办 + 状态。
-- 可重复执行。权限：老师登录后可读写（is_teacher）；云端邮件 Routine 没有登录，
-- 只能通过 desk_context / desk_ingest 两个函数、凭口令写入，碰不到其他任何表。
-- 口令不写在这个文件里（仓库是公开的）：跑完本文件后，另外执行一次
--   select public.desk_set_secret('ingest_token', '<口令>');

create table if not exists public.desk_items (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('email', 'task', 'meeting')),
  source_id   text unique,                 -- Gmail message id / 日历 event id；手动待办为空
  title       text not null,
  detail      text,                        -- 要点
  action      text,                        -- 需要做什么
  level       text check (level in ('red', 'orange', 'green')),   -- 邮件分级（Routine 给的）
  weight      text check (weight in ('high', 'normal')),          -- 不做的后果：上级/家长/成绩 = high
  due_at      timestamptz,
  starts_at   timestamptz,                 -- 会议
  ends_at     timestamptz,
  location    text,
  sender      text,
  url         text,
  student_ids text[] not null default '{}',
  done        boolean not null default false,
  done_at     timestamptz,
  gmail_read  boolean not null default false,   -- 勾掉后 Routine 已在 Gmail 标为已读
  hidden      boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists desk_items_open on public.desk_items(done, hidden);

create table if not exists public.desk_state (
  key        text primary key,             -- last_run / makeup / makeup_exempt / run_request
  value      jsonb,
  updated_at timestamptz not null default now()
);

-- 口令与触发地址：开了 RLS 但不给任何 policy → 网页和 API 都读不到，只有下面的函数能读
create table if not exists public.desk_secret (
  key   text primary key,
  value text not null
);

do $$
declare t text;
begin
  foreach t in array array['desk_items', 'desk_state'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_teacher on public.%I', t, t);
    execute format('create policy %I_teacher on public.%I for all using (public.is_teacher()) with check (public.is_teacher())', t, t);
  end loop;
  alter table public.desk_secret enable row level security;
end $$;

-- 老师设置口令/触发地址（只能写，不能读回来）
create or replace function public.desk_set_secret(p_key text, p_value text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_teacher() and current_user not in ('postgres', 'supabase_admin') then
    raise exception 'forbidden';
  end if;
  if p_key = 'ingest_token' then
    p_value := encode(sha256(convert_to(p_value, 'UTF8')), 'hex');   -- 只存哈希
  end if;
  insert into desk_secret(key, value) values (p_key, p_value)
    on conflict (key) do update set value = excluded.value;
end $$;

create or replace function public.desk_token_ok(p_token text)
returns boolean language sql security definer set search_path = public stable as $$
  select coalesce(p_token, '') <> '' and exists (
    select 1 from desk_secret where key = 'ingest_token'
      and value = encode(sha256(convert_to(p_token, 'UTF8')), 'hex'));
$$;
revoke execute on function public.desk_token_ok(text) from public, anon, authenticated;

-- Routine 开始时调用：上次覆盖到哪、名单（认学生用）、勾掉待标已读的邮件、还开着的邮件待办
create or replace function public.desk_context(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not desk_token_ok(p_token) then raise exception 'bad token'; end if;
  return jsonb_build_object(
    'last_run', (select value from desk_state where key = 'last_run'),
    'makeup',   (select value from desk_state where key = 'makeup'),
    'students', coalesce((select jsonb_agg(jsonb_build_object(
                   'id', s.id, 'class', c.name, 'num', s.num, 'name', s.name, 'eng_name', s.eng_name) order by s.id)
                 from cls_students s join cls_classes c on c.id = s.class_id where s.active), '[]'),
    'to_mark_read', coalesce((select jsonb_agg(source_id) from desk_items
                 where kind = 'email' and done and not gmail_read and source_id is not null), '[]'),
    'open_emails', coalesce((select jsonb_agg(jsonb_build_object(
                   'source_id', source_id, 'title', title, 'level', level, 'due_at', due_at))
                 from desk_items where kind = 'email' and not done and not hidden), '[]')
  );
end $$;

-- Routine 结束时调用一次，全部写进来：
-- { items:[{source_id, kind, title, detail, action, level, weight, due_at, starts_at, ends_at, location, sender, url, student_ids}],
--   marked_read:[source_id…], makeup:{deadline, closes_note, source_id} | null,
--   run:{covered_until, summary, new_count} }
create or replace function public.desk_ingest(p_token text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare it jsonb; n int := 0; m int := 0;
begin
  if not desk_token_ok(p_token) then raise exception 'bad token'; end if;

  for it in select * from jsonb_array_elements(coalesce(p_payload->'items', '[]')) loop
    if coalesce(it->>'source_id', '') = '' or coalesce(it->>'title', '') = '' then continue; end if;
    insert into desk_items(kind, source_id, title, detail, action, level, weight, due_at, starts_at, ends_at,
                           location, sender, url, student_ids)
    values (coalesce(it->>'kind', 'email'), it->>'source_id', it->>'title', it->>'detail', it->>'action',
            nullif(it->>'level', ''), nullif(it->>'weight', ''),
            nullif(it->>'due_at', '')::timestamptz, nullif(it->>'starts_at', '')::timestamptz,
            nullif(it->>'ends_at', '')::timestamptz, it->>'location', it->>'sender', it->>'url',
            coalesce((select array_agg(x) from jsonb_array_elements_text(it->'student_ids') x), '{}'))
    on conflict (source_id) do update set       -- 内容可以更新；勾掉/隐藏的状态不动
      kind = excluded.kind, title = excluded.title, detail = excluded.detail, action = excluded.action,
      level = excluded.level, weight = excluded.weight, due_at = excluded.due_at,
      starts_at = excluded.starts_at, ends_at = excluded.ends_at, location = excluded.location,
      sender = excluded.sender, url = excluded.url, student_ids = excluded.student_ids, updated_at = now();
    n := n + 1;
  end loop;

  update desk_items set gmail_read = true, updated_at = now()
   where source_id in (select jsonb_array_elements_text(coalesce(p_payload->'marked_read', '[]')));
  get diagnostics m = row_count;

  if jsonb_typeof(p_payload->'makeup') = 'object' then
    insert into desk_state(key, value) values ('makeup', p_payload->'makeup')
      on conflict (key) do update set value = coalesce(desk_state.value, '{}') || excluded.value, updated_at = now();
  end if;

  if jsonb_typeof(p_payload->'run') = 'object' then
    insert into desk_state(key, value)
      values ('last_run', (p_payload->'run') || jsonb_build_object('at', now(), 'upserted', n))
      on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;

  return jsonb_build_object('ok', true, 'upserted', n, 'marked_read', m);
end $$;

grant execute on function public.desk_context(text) to anon, authenticated;
grant execute on function public.desk_ingest(text, jsonb) to anon, authenticated;

-- 面板正中的按钮：请云端马上跑一次邮件整理（3 分钟内只触发一次）。
-- 需要 pg_net 扩展 + 两条 secret：run_url（Routine 的触发地址）、run_headers（JSON 文本，含授权头）。
-- 没配好时返回 not_configured，页面只做本地重排。
create or replace function public.desk_run_now()
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_url text; v_headers text; last timestamptz; rid bigint;
begin
  if not public.is_teacher() then raise exception 'forbidden'; end if;
  select (value->>'at')::timestamptz into last from desk_state where key = 'run_request';
  if last is not null and last > now() - interval '3 minutes' then
    return jsonb_build_object('ok', true, 'throttled', true, 'at', last);
  end if;
  select value into v_url from desk_secret where key = 'run_url';
  select value into v_headers from desk_secret where key = 'run_headers';
  if v_url is null then return jsonb_build_object('ok', false, 'reason', 'not_configured'); end if;
  execute 'select net.http_post(url := $1, headers := $2::jsonb, body := $3::jsonb)'
    into rid using v_url, coalesce(v_headers, '{}'), '{"text":"desk button"}';
  insert into desk_state(key, value) values ('run_request', jsonb_build_object('at', now(), 'request_id', rid))
    on conflict (key) do update set value = excluded.value, updated_at = now();
  return jsonb_build_object('ok', true, 'request_id', rid);
end $$;
grant execute on function public.desk_run_now() to authenticated;

-- 按钮发出请求后，页面用它看云端有没有接住（pg_net 异步发送，结果落在 net._http_response）。
-- 返回 {state:'pending'} / {state:'ok'} / {state:'failed', status, message}
create or replace function public.desk_run_check(p_request_id bigint)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r record;
begin
  if not public.is_teacher() then raise exception 'forbidden'; end if;
  begin
    execute 'select status_code, error_msg, timed_out, left(content, 300) as content
             from net._http_response where id = $1' into r using p_request_id;
  exception when undefined_table or invalid_schema_name then
    return jsonb_build_object('state', 'failed', 'message', 'pg_net 没装');
  end;
  if r is null then return jsonb_build_object('state', 'pending'); end if;
  if r.status_code between 200 and 299 then return jsonb_build_object('state', 'ok'); end if;
  return jsonb_build_object('state', 'failed', 'status', r.status_code,
    'message', coalesce(r.error_msg, case when r.timed_out then 'timeout' end, r.content));
end $$;
grant execute on function public.desk_run_check(bigint) to authenticated;
