-- 灵动岛：面板底部的指令框「交给 Claude」（先 desk.sql、desk_reply.sql）。可重复执行。
-- 流程：她写一句话 → desk_cmd_ask('ask', 话, 面板上下文) → pg_net 叫醒「Desk commands」Routine
--      → Routine 只读（翻邮件、看上下文），回一个「打算怎么做」的清单（plan），不改任何东西
--      → 她在面板上勾选、点确认 → 面板自己写待办 / 补考日期；要动 Google 日历的部分
--      → desk_cmd_ask('apply', …, {calendar:[…]}) → Routine 只建/改/删清单里的日历事件，回填事件 id。

alter table public.desk_commands alter column item_id drop not null;
alter table public.desk_commands drop constraint if exists desk_commands_kind_check;
alter table public.desk_commands add constraint desk_commands_kind_check check (kind in ('draft', 'send', 'ask', 'apply'));
alter table public.desk_commands add column if not exists context jsonb;   -- ask：面板给的上下文；apply：要执行的日历动作
alter table public.desk_commands add column if not exists plan jsonb;      -- ask 的结果：打算做的事（她确认前什么都不改）

-- 面板下一条通用指令（老师登录）。返回 {ok, id, request_id} 或 {ok:false, reason}
create or replace function public.desk_cmd_ask(p_kind text, p_text text, p_context jsonb, p_parent uuid default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_id uuid; v_url text; v_headers text; rid bigint;
begin
  if not public.is_teacher() then raise exception 'forbidden'; end if;
  if p_kind not in ('ask', 'apply') or coalesce(btrim(p_text), '') = '' then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;
  if p_kind = 'apply' and jsonb_typeof(p_context->'calendar') is distinct from 'array' then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;
  if exists (select 1 from desk_commands where kind in ('ask', 'apply') and status in ('pending', 'running')
             and created_at > now() - interval '15 minutes') then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  select value into v_url from desk_secret where key = 'cmd_url';
  select value into v_headers from desk_secret where key = 'cmd_headers';
  if v_url is null then return jsonb_build_object('ok', false, 'reason', 'not_configured'); end if;

  insert into desk_commands(item_id, kind, parent_id, instruction, context)
    values (null, p_kind, p_parent, left(p_text, 2000), p_context)
    returning id into v_id;
  execute 'select net.http_post(url := $1, headers := $2::jsonb, body := $3::jsonb)'
    into rid using v_url, coalesce(v_headers, '{}'), jsonb_build_object('text', 'desk command ' || v_id)::text;
  update desk_commands set request_id = rid where id = v_id;
  return jsonb_build_object('ok', true, 'id', v_id, 'request_id', rid);
end $$;
grant execute on function public.desk_cmd_ask(text, text, jsonb, uuid) to authenticated;

-- Routine 领任务：在 desk_reply.sql 的基础上，ask/apply 没有对应邮件，带上 context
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
      'id', t.id, 'kind', t.kind, 'instruction', t.instruction, 'body', t.body, 'context', t.context,
      'email', case when i.id is not null then jsonb_build_object('message_id', i.source_id, 'subject', i.title, 'sender', i.sender,
                                  'url', i.url, 'detail', i.detail, 'student_ids', i.student_ids) end,
      'draft', case when t.kind = 'send' then jsonb_build_object(
                 'draft_id', p.draft_id, 'to', p.draft_to, 'cc', p.draft_cc,
                 'subject', p.draft_subject) end
    ) order by t.created_at), '[]'::jsonb)
    into out
    from taken t left join desk_items i on i.id = t.item_id
    left join desk_commands p on p.id = t.parent_id;
  return out;
end $$;
grant execute on function public.desk_cmd_take(text) to anon, authenticated;

-- Routine 回报结果。在 desk_reply.sql 的基础上：
--   ask：可带 plan（数组）；apply：可带 calendar:[{key, cal_id}]，回填到 desk_state.makeup_sched[key].cal_id
create or replace function public.desk_cmd_finish(p_token text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c desk_commands; st text := p_payload->>'status'; v jsonb; e jsonb;
begin
  if not public.desk_token_ok(p_token) then raise exception 'bad token'; end if;
  if st not in ('done', 'failed') then raise exception 'bad status'; end if;
  select * into c from desk_commands where id = (p_payload->>'id')::uuid;
  if c.id is null then raise exception 'no such command'; end if;
  if c.status <> 'running' then return jsonb_build_object('ok', false, 'reason', 'not_running'); end if;
  update desk_commands set
    status        = st,
    result        = left(p_payload->>'result', 1000),
    draft_id      = coalesce(p_payload->>'draft_id', draft_id),
    draft_to      = case when jsonb_typeof(p_payload->'to') = 'array'
                         then array(select jsonb_array_elements_text(p_payload->'to')) else draft_to end,
    draft_cc      = case when jsonb_typeof(p_payload->'cc') = 'array'
                         then array(select jsonb_array_elements_text(p_payload->'cc')) else draft_cc end,
    draft_subject = coalesce(p_payload->>'subject', draft_subject),
    draft_body    = coalesce(p_payload->>'body', draft_body),
    plan          = case when c.kind = 'ask' and jsonb_typeof(p_payload->'plan') = 'array' then p_payload->'plan' else plan end,
    updated_at    = now()
    where id = c.id;
  if c.kind = 'send' and st = 'done' then
    update desk_items set done = true, done_at = now(), updated_at = now() where id = c.item_id;
  end if;
  -- 日历事件 id 回填到补考安排上（面板确认时已先写好日期，这里只补 cal_id；删掉的写 null）
  if c.kind = 'apply' and jsonb_typeof(p_payload->'calendar') = 'array' then
    select value into v from desk_state where key = 'makeup_sched' for update;
    v := coalesce(v, '{}'::jsonb);
    for e in select * from jsonb_array_elements(p_payload->'calendar') loop
      if jsonb_typeof(v->(e->>'key')) = 'object' then
        v := jsonb_set(v, array[e->>'key', 'cal_id'], coalesce(e->'cal_id', 'null'::jsonb));
      end if;
    end loop;
    insert into desk_state(key, value, updated_at) values ('makeup_sched', v, now())
      on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;
  return jsonb_build_object('ok', true);
end $$;
grant execute on function public.desk_cmd_finish(text, jsonb) to anon, authenticated;
