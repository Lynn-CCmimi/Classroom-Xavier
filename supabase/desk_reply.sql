-- 灵动岛：在面板上回复邮件（先 desk.sql）。可重复执行。
-- 流程：面板上写要点 → desk_cmd_create('draft') → pg_net 叫醒「Desk commands」Routine
--      → Routine 凭口令 desk_cmd_take 领任务、在 Gmail 建草稿、desk_cmd_finish 写回草稿
--      → 她在面板改好点发送 → desk_cmd_create('send', 正文) → Routine 用她确认的正文更新草稿并发出。
-- 触发地址/口令：desk_set_secret('cmd_url', …) / desk_set_secret('cmd_headers', …)，不写在本文件里。

create table if not exists public.desk_commands (
  id            uuid primary key default gen_random_uuid(),
  item_id       uuid not null references public.desk_items(id) on delete cascade,
  kind          text not null check (kind in ('draft', 'send')),
  parent_id     uuid references public.desk_commands(id) on delete set null,  -- send → 对应的 draft
  instruction   text,                 -- draft：她的要点（中文也行）
  body          text,                 -- send：她确认过的正文（原样发出）
  status        text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed')),
  draft_id      text,                 -- Gmail 草稿 id
  draft_to      text[],
  draft_cc      text[],
  draft_subject text,
  draft_body    text,
  result        text,                 -- 失败原因 / 发送后的说明
  request_id    bigint,               -- pg_net 请求号，用 desk_run_check 看云端接住没有
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists desk_commands_item on public.desk_commands(item_id, created_at desc);
create index if not exists desk_commands_open on public.desk_commands(status) where status in ('pending', 'running');

alter table public.desk_commands enable row level security;
drop policy if exists desk_commands_teacher_read on public.desk_commands;
create policy desk_commands_teacher_read on public.desk_commands for select using (public.is_teacher());
-- 写入只走下面的函数

-- 面板下指令（老师登录）。返回 {ok, id, request_id} 或 {ok:false, reason}
create or replace function public.desk_cmd_create(p_item uuid, p_kind text, p_text text, p_parent uuid default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare it desk_items; par desk_commands; v_id uuid; v_url text; v_headers text; rid bigint;
begin
  if not public.is_teacher() then raise exception 'forbidden'; end if;
  select * into it from desk_items where id = p_item;
  if it.id is null or it.kind <> 'email' or it.source_id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_email');
  end if;
  if p_kind not in ('draft', 'send') or coalesce(btrim(p_text), '') = '' then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;
  if exists (select 1 from desk_commands where item_id = p_item and status in ('pending', 'running')
             and created_at > now() - interval '15 minutes') then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  if p_kind = 'send' then
    select * into par from desk_commands where id = p_parent and item_id = p_item and kind = 'draft';
    if par.id is null or par.status <> 'done' or par.draft_id is null then
      return jsonb_build_object('ok', false, 'reason', 'no_draft');
    end if;
  end if;
  select value into v_url from desk_secret where key = 'cmd_url';
  select value into v_headers from desk_secret where key = 'cmd_headers';
  if v_url is null then return jsonb_build_object('ok', false, 'reason', 'not_configured'); end if;

  insert into desk_commands(item_id, kind, parent_id, instruction, body)
    values (p_item, p_kind, case when p_kind = 'send' then p_parent end,
            case when p_kind = 'draft' then p_text end,
            case when p_kind = 'send' then p_text end)
    returning id into v_id;
  execute 'select net.http_post(url := $1, headers := $2::jsonb, body := $3::jsonb)'
    into rid using v_url, coalesce(v_headers, '{}'), jsonb_build_object('text', 'desk command ' || v_id)::text;
  update desk_commands set request_id = rid where id = v_id;
  return jsonb_build_object('ok', true, 'id', v_id, 'request_id', rid);
end $$;
grant execute on function public.desk_cmd_create(uuid, text, text, uuid) to authenticated;

-- 面板放弃一条还没执行的指令（云端没接住时）
create or replace function public.desk_cmd_cancel(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_teacher() then raise exception 'forbidden'; end if;
  update desk_commands set status = 'failed', result = left(p_reason, 300), updated_at = now()
    where id = p_id and status = 'pending';
end $$;
grant execute on function public.desk_cmd_cancel(uuid, text) to authenticated;

-- Routine 领任务（凭口令）：只领 30 分钟内的；更早的待办直接作废，免得隔很久才突然发出去
create or replace function public.desk_cmd_take(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare out jsonb;
begin
  if not public.desk_token_ok(p_token) then raise exception 'bad token'; end if;
  update desk_commands set status = 'failed', result = '超时没执行，已作废', updated_at = now()
    where status = 'pending' and created_at <= now() - interval '30 minutes';
  with taken as (
    update desk_commands set status = 'running', updated_at = now()
      where status = 'pending' returning *
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'kind', t.kind, 'instruction', t.instruction, 'body', t.body,
      'email', jsonb_build_object('message_id', i.source_id, 'subject', i.title, 'sender', i.sender,
                                  'url', i.url, 'detail', i.detail, 'student_ids', i.student_ids),
      'draft', case when t.kind = 'send' then jsonb_build_object(
                 'draft_id', p.draft_id, 'to', p.draft_to, 'cc', p.draft_cc,
                 'subject', p.draft_subject) end
    ) order by t.created_at), '[]'::jsonb)
    into out
    from taken t join desk_items i on i.id = t.item_id
    left join desk_commands p on p.id = t.parent_id;
  return out;
end $$;
grant execute on function public.desk_cmd_take(text) to anon, authenticated;

-- Routine 回报结果（凭口令）。p_payload = {id, status:'done'|'failed', result?, draft_id?, to?, cc?, subject?, body?}
create or replace function public.desk_cmd_finish(p_token text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c desk_commands; st text := p_payload->>'status';
begin
  if not public.desk_token_ok(p_token) then raise exception 'bad token'; end if;
  if st not in ('done', 'failed') then raise exception 'bad status'; end if;
  select * into c from desk_commands where id = (p_payload->>'id')::uuid;
  if c.id is null then raise exception 'no such command'; end if;
  if c.status <> 'running' then return jsonb_build_object('ok', false, 'reason', 'not_running'); end if;
  update desk_commands set
    status        = st,
    result        = left(p_payload->>'result', 500),
    draft_id      = coalesce(p_payload->>'draft_id', draft_id),
    draft_to      = case when jsonb_typeof(p_payload->'to') = 'array'
                         then array(select jsonb_array_elements_text(p_payload->'to')) else draft_to end,
    draft_cc      = case when jsonb_typeof(p_payload->'cc') = 'array'
                         then array(select jsonb_array_elements_text(p_payload->'cc')) else draft_cc end,
    draft_subject = coalesce(p_payload->>'subject', draft_subject),
    draft_body    = coalesce(p_payload->>'body', draft_body),
    updated_at    = now()
    where id = c.id;
  if c.kind = 'send' and st = 'done' then
    update desk_items set done = true, done_at = now(), updated_at = now() where id = c.item_id;
  end if;
  return jsonb_build_object('ok', true);
end $$;
grant execute on function public.desk_cmd_finish(text, jsonb) to anon, authenticated;
