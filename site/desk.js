// 桌面灵动岛：手机/iPad 直接打开 desk.html；Mac 胶囊加载 desk.html?capsule（WKWebView，见 Code/desk-island）。
// 数据：desk_items / desk_state（邮件待办、会议、手动待办、状态）+ 课堂系统的成绩/学生/设置（算补考）。
// 本地预览：desk.html?dev —— 用 dev-seed.json + 假邮件，不碰后台。
import * as L from './desklogic.js';

const CONFIG = window.CLASSROOM_CONFIG || {};
const DEV = location.protocol === 'file:' || /[?&]dev\b/.test(location.search);
const CAPSULE = /[?&]capsule\b/.test(location.search);
const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.desk;
const post = msg => { try { bridge && bridge.postMessage(msg); } catch (e) { /* 浏览器里没有 */ } };
const $ = s => document.querySelector(s);
const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ls = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 隐私模式 */ } } };

const S = { classes: [], students: [], exams: [], settings: {}, items: [], state: {}, cmds: [], cal: { days: {} } };
const ui = { open: new Set(), view: CAPSULE ? 'pill' : 'panel', running: null, lastRender: new Set() };

if (CAPSULE) { document.body.classList.add('capsule'); document.body.dataset.view = 'pill'; }

// ---------- 后台 ----------
let client = null;
async function sb() {
  if (client) return client;
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm');
  client = createClient(CONFIG.url, CONFIG.anonKey);
  return client;
}
async function all(table, q = x => x) {
  const db = await sb(); const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(db.from(table).select('*')).range(from, from + 999);
    if (error) throw error;
    out.push(...data); if (data.length < 1000) break;
  }
  return out;
}
async function write(fn) {
  if (DEV) return;
  const db = await sb(); const { error, data } = await fn(db);
  if (error) { toast('没存上：' + (error.message || error)); throw error; }
  return data;
}

async function loadCore() {
  try { S.cal = await (await fetch('calendar.json?v=' + L.ymd(new Date()))).json(); } catch (e) { /* 没有也能用 */ }
  if (DEV) {
    const d = await (await fetch('dev-seed.json')).json();
    Object.assign(S, { classes: d.classes, students: d.students, exams: d.exams, settings: d.settings || {} });
    // 假的成绩簿：10H 的「听写3」有 3 个人没考
    const c = S.classes.find(x => x.id === 'G10H') || S.classes[0];
    const roster = S.students.filter(s => s.class_id === c.id && s.active !== false);
    S.settings.current_term = 'Q2';
    S.settings.gb_config = { [`${c.id}|Q2`]: { items: [{ id: 'dv3', name: '听写3', group: 'g', mode: 'raw', max: 50 }], tracks: { std: { cats: [{ id: 'c', groups: [{ id: 'g' }] }] } } } };
    S.exams = S.exams.concat(roster.slice(3).map(s => ({ student_id: s.id, term: 'Q2', name: '听写3', raw: '40', score: 40, grade: 'B' })));
    return;
  }
  const [classes, students, settings] = await Promise.all([all('cls_classes', q => q.order('sort')), all('cls_students'), all('cls_settings')]);
  S.settings = Object.fromEntries(settings.map(r => [r.key, r.value]));
  const term = S.settings.current_term || 'Q1';
  S.exams = await all('cls_exams', q => q.eq('term', term));
  Object.assign(S, { classes, students });
}
async function loadDesk() {
  if (DEV) { if (!S.items.length) S.items = devItems(); return; }
  const since = new Date(Date.now() - 3 * 86400000).toISOString();
  const [items, state, cmds] = await Promise.all([all('desk_items', q => q.eq('hidden', false).eq('done', false)), all('desk_state'),
    all('desk_commands', q => q.gte('created_at', since).order('created_at')).catch(() => [])]);   // 回复功能的表还没建时照常能用
  S.items = items; S.cmds = cmds;
  S.state = Object.fromEntries(state.map(r => [r.key, r.value]));
}
const setState = async (key, value) => { S.state[key] = value; await write(db => db.from('desk_state').upsert({ key, value, updated_at: new Date().toISOString() })); };

// ---------- 派生 ----------
const term = () => S.settings.current_term || 'Q1';
const stuById = id => S.students.find(s => s.id === id);
const clsName = id => (S.classes.find(c => c.id === id) || {}).name || '';
const stuLabel = s => s ? `${clsName(s.class_id)} ${s.num ?? ''} ${s.name}` : '';
function exemptCfg() { return S.state.makeup_exempt || { students: [], items: [] }; }
function currentMakeups(now = new Date()) {
  const mk = S.state.makeup || {};
  return L.computeMakeups({ classes: S.classes, students: S.students, exams: S.exams, settings: S.settings, term: term(), exempt: exemptCfg(), deadline: mk.deadline || null, now });
}

function buildItems(now = new Date()) {
  const out = [];
  for (const it of S.items) {
    if (it.kind === 'meeting' || it.kind === 'article') continue;   // 会议进时间轴，每日拓展文章单独一栏
    out.push({ ...it, due: it.due_at, id: it.id });
  }
  const mks = currentMakeups(now), sched = S.state.makeup_sched || {};
  L.splitScheduled(mks, sched).forEach(m => out.push(m));
  // 邮件里约了、成绩簿里还看不到的（以邮件为准）
  const shown = new Set(mks.flatMap(m => m.students.map(s => `${s.id}|${m.item.name}`)));
  L.extraScheduled({ sched, shown, students: S.students, classes: S.classes, exams: S.exams, settings: S.settings, term: term() }).forEach(m => out.push(m));
  const quads = { q1: [], q2: [], q3: [], q4: [] };
  out.forEach(it => quads[L.quadrantOf(it, now)].push(it));
  Object.keys(quads).forEach(k => { quads[k] = L.sortItems(quads[k]); });
  return quads;
}

// 她的学校日历里本来就有课，标题形如「09E (D3 P2)（PAL 线上日）」：有这种就用日历的课、从里面认 Day，不再套课表
// 「(D4 P1)」这个标记会议也会带（如 DEPT MTG），所以「是课」还要求标题以班号开头
const DAYTAG = /\(D(\d)\s*P(\d)\)/;
const CLASS_RE = { test: t => DAYTAG.test(t) && /^\s*0?\d{1,2}[A-Z]\b/.test(t) };
const cleanClass = t => t.replace(DAYTAG, '').replace(/^0(\d)/, '$1').replace(/\s+/g, ' ').trim();
function timelineEvents(now = new Date()) {
  const date = L.ymd(now);
  const d = L.dayOf(date, S.cal, S.settings.day_override);
  const today = S.items.filter(it => it.kind === 'meeting' && it.starts_at && L.ymd(new Date(it.starts_at)) === date);
  const calClasses = today.filter(it => CLASS_RE.test(it.title));
  const tagged = today.find(it => DAYTAG.test(it.title));
  if (tagged && !d.manual && !d.day) { d.day = +tagged.title.match(DAYTAG)[1]; d.fromCal = true; }
  const evs = calClasses.length ? [] : L.classesOn(date, d.day).map(e => ({ ...e, id: 'c:' + date + e.title + +e.start }));
  today.forEach(it => {
    const isClass = CLASS_RE.test(it.title);
    evs.push({ kind: isClass ? 'class' : 'meeting', id: it.id, title: cleanClass(it.title), room: it.location || '', start: new Date(it.starts_at), end: it.ends_at ? new Date(it.ends_at) : new Date(+new Date(it.starts_at) + 3600000), url: it.url });
  });
  evs.sort((a, b) => a.start - b.start);
  const upcoming = S.items.filter(it => it.kind === 'meeting' && !CLASS_RE.test(it.title) && it.starts_at && +L.startOfDay(new Date(it.starts_at)) > +L.endOfDay(now) && +new Date(it.starts_at) < +now + 7 * 86400000)
    .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
  return { day: d, evs, upcoming };
}

// ---------- 渲染 ----------
const hm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const WD = '日一二三四五六';

function renderHeader(now) {
  const { day } = timelineEvents(now);
  $('#today').innerHTML = `<b>${now.getMonth() + 1}月${now.getDate()}日 周${WD[now.getDay()]}</b>
    <button class="daychip ${day.day ? 'set' : ''}" id="dayBtn" title="${day.fromCal ? '从你的学校日历认出来的' : '今天是 Day 几（和课堂系统共用）'}">${day.day ? 'D' + day.day : 'Day ?'}</button>
    <span class="note">${h(day.note)}</span>`;
  $('#dayBtn').onclick = openDayPicker;
  const st = L.staleness((S.state.last_run || {}).at, now);
  const hl = $('#health'); hl.textContent = DEV ? '本地预览' : st.text; hl.className = 'health' + (st.stale && !DEV ? ' stale' : '');
}

function renderTimeline(now) {
  const { day, evs, upcoming } = timelineEvents(now);
  const tl = $('#timeline');
  if (!evs.length) {
    tl.innerHTML = `<div class="tl-empty">${day.day ? '今天没有课' : '今天是 Day 几？点上面的「Day ?」设一下，课表就出来了'}</div>`;
  } else {
    tl.innerHTML = evs.map(e => {
      const past = +e.end < +now, cur = +e.start <= +now && +now < +e.end, soon = !cur && +e.start > +now && +e.start - +now < 15 * 60000;
      return `<div class="ev ${e.kind === 'meeting' ? 'meet' : ''} ${past ? 'past' : ''} ${cur ? 'now' : ''} ${soon ? 'soon' : ''}"><span class="t">${hm(e.start)}</span><b>${h(e.title)}</b>${e.room ? `<span class="r">${h(e.room)}</span>` : ''}</div>`;
    }).join('');
    const cur = tl.querySelector('.now, .soon') || [...tl.querySelectorAll('.ev')].find(x => !x.classList.contains('past'));
    if (cur) tl.scrollLeft = Math.max(0, cur.offsetLeft - 40);
  }
  const up = upcoming.slice(0, 3).map(it => { const d = new Date(it.starts_at); return `周${WD[d.getDay()]} ${hm(d)} ${h(cleanClass(it.title))}`; });
  $('#timeline').insertAdjacentHTML('afterend', '');
  let u = $('#upcoming'); if (!u) { u = document.createElement('div'); u.id = 'upcoming'; u.className = 'upcoming'; tl.after(u); }
  u.innerHTML = up.length ? '接下来：' + up.join(' · ') : '';
  u.hidden = !up.length;
}

function cardHtml(it, now) {
  const open = ui.open.has(it.id);
  const due = it.due ? L.dueLabel(it.due, now) : '';
  const over = it.due && +new Date(it.due) < +now;
  if (it.kind === 'makeup') {
    const dl = (S.state.makeup || {}).deadline;
    const mails = S.items.filter(x => x.kind === 'email' && (x.student_ids || []).length);
    const rows = it.students.map(s => {
      const mail = mails.find(x => x.student_ids.includes(s.id));
      return `<div class="mkrow"><span class="nm">${s.num ?? ''} ${h(s.name)}</span>
        ${mail ? `<a href="${h(mail.url || '#')}" target="_blank" rel="noopener" title="${h(mail.title)}">✉</a>` : ''}
        ${it.item.missing ? `<button data-mkdone="${h(s.id)}" class="mkdone" title="成绩簿里还没有这一项；补完了点这里，日历里那条留着">补完了</button>` : `<input data-score="${h(s.id)}" placeholder="${it.item.mode === 'letter' ? 'A+…F' : it.item.max ? '/' + it.item.max : '分数'}" inputmode="decimal">`}
        ${it.sched ? `<button data-unsched="${h(s.id)}" title="不按这天补了（日历里那条也删掉）">取消日期</button>` : `<button data-skip="${h(s.id)}" title="这个人这一项不用补">不补</button>`}</div>`;
    }).join('');
    const x = it.sched;
    const sub = x ? `<span class="due ${over ? 'over' : ''}">${h(L.dueLabel(it.due, now))}${x.note ? ' · ' + h(x.note) : ''}</span>${x.cal_id ? '<span class="tag cal">已进日历</span>' : ''}${it.extra && it.item.missing ? '<span class="tag">成绩簿里还没有这项</span>' : ''}${dl ? `<span>登分截止 ${h(L.dueLabel(L.endOfDay(new Date(dl + 'T00:00:00')), now))}</span>` : ''}`
      : `<span>${it.students.length} 人没考</span>${dl ? `<span class="due ${over ? 'over' : ''}">登分截止 ${h(L.dueLabel(it.due, now))}</span>` : '<span>登分截止日未知</span>'}`;
    return `<div class="card" data-id="${h(it.id)}"><div class="body" data-toggle>
      <div class="tt">${h(it.title)}</div>
      <div class="sub">${sub}</div>
      ${open ? `<div class="mk">${rows}</div>` : ''}</div></div>`;
  }
  const stus = (it.student_ids || []).map(stuById).filter(Boolean);
  const rp = it.kind === 'email' ? replyState(it.id) : null;
  const rpTag = !rp ? '' : rp.stage === 'drafting' ? '<span class="tag rp">起草中…</span>' : rp.stage === 'sending' ? '<span class="tag rp">发送中…</span>'
    : rp.stage === 'review' ? '<span class="tag rp on">草稿好了</span>' : '';
  return `<div class="card" data-id="${h(it.id)}">
    <button class="ck" data-done title="做完了" aria-label="做完了"></button>
    <div class="body" data-toggle>
      <div class="tt">${h(it.title)}</div>
      <div class="sub">${due ? `<span class="due ${over ? 'over' : ''}">${h(due)}</span>` : ''}${it.sender ? `<span>${h(it.sender)}</span>` : ''}${it.kind === 'email' ? '<span class="tag mail">邮件</span>' : ''}${rpTag}${stus.map(s => `<span class="tag stu">${h(stuLabel(s))}</span>`).join('')}</div>
      ${open && (it.action || it.detail) ? `<div class="det">${it.action ? '<b>要做：</b>' + h(it.action) + '\n' : ''}${h(it.detail || '')}</div>` : ''}
      ${open ? `<div class="acts">${it.kind === 'email' ? '<button data-reply class="pri">回复</button>' : ''}${it.url ? `<a href="${h(it.url)}" target="_blank" rel="noopener">打开邮件</a>` : ''}${it.kind === 'task' ? '<button data-del>删除</button>' : '<button data-hide>不用管</button>'}</div>` : ''}
    </div></div>`;
}

// 每日拓展文章（kind = article）：不进四象限，单独一栏；点一下展开/收起，「读完了」= done
function artHtml(it) {
  const open = ui.open.has(String(it.id));
  return `<div class="card art-card" data-id="${h(it.id)}">
    <button class="ck" data-done title="读完了" aria-label="读完了"></button>
    <div class="body" data-toggle>
      <div class="tt">${h(it.title)}</div>
      <div class="sub"><span>${h(it.sender || '每日拓展')}</span></div>
      <div class="det art-text ${open ? '' : 'clip'}">${h(it.detail || '')}</div>
    </div></div>`;
}
function renderArticles() {
  const box = $('#art');
  const arts = S.items.filter(it => it.kind === 'article' && !it.done)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  box.hidden = !arts.length;
  box.innerHTML = arts.map(artHtml).join('');
}

let lastQuads = null;
function render({ fly = false } = {}) {
  const now = new Date();
  renderHeader(now); renderTimeline(now); renderArticles();
  const quads = buildItems(now);
  lastQuads = quads;
  const before = ui.lastRender;
  const seenNow = new Set();
  for (const q of ['q1', 'q2', 'q3', 'q4']) {
    const sec = $(`.quad[data-q="${q}"]`);
    const list = quads[q];
    sec.querySelector('.n').textContent = list.length || '';
    sec.querySelector('.list').innerHTML = list.length ? list.map(it => cardHtml(it, now)).join('') : `<div class="empty">${q === 'q1' ? '今天没有非做不可的 ✓' : '空'}</div>`;
    list.forEach(it => seenNow.add(it.id));
  }
  S.items.forEach(it => { if (it.kind === 'article') seenNow.add(it.id); });   // 文章卡不进格子，但也不该每次重画都「冒出来」一下
  ui.lastRender = seenNow;
  bindCards();
  // 按钮钉在两排格子之间的缝上（两排高度不一样时，网格正中不是缝）
  const q1 = $('.quad[data-q="q1"]'), q2 = $('.quad[data-q="q2"]');
  const rb = $('#runBtn');
  const seam = getComputedStyle(rb).position === 'absolute' ? (Math.max(q1.offsetHeight, q2.offsetHeight) + 5) + 'px' : '';
  rb.style.top = seam;
  $('#grid').style.setProperty('--seam', seam || '50%');   // 横向那根细线跟着按钮走
  const cards = [...document.querySelectorAll('.card')];
  if (fly) flyIn(cards);
  else if (before.size) cards.filter(c => !before.has(c.dataset.id)).forEach(c => c.classList.add('fresh'));
  updatePill(quads, now);
  renderAskBar();
}

// 从中间按钮飞进各自的格子
function flyIn(cards) {
  const b = $('#runBtn').getBoundingClientRect();
  const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
  cards.forEach((c, i) => {
    const r = c.getBoundingClientRect();
    c.style.transition = 'none';
    c.style.transform = `translate(${cx - (r.left + r.width / 2)}px, ${cy - (r.top + r.height / 2)}px) scale(.2)`;
    c.style.opacity = '0';
  });
  requestAnimationFrame(() => requestAnimationFrame(() => cards.forEach((c, i) => {
    c.style.transition = `transform .62s cubic-bezier(.2,.9,.25,1.08) ${i * 45}ms, opacity .35s ${i * 45}ms`;
    c.style.transform = ''; c.style.opacity = '';
  })));
}

function bindCards() {
  document.querySelectorAll('.card').forEach(card => {
    const id = card.dataset.id;
    const item = Object.values(lastQuads).flat().concat(S.items.filter(x => x.kind === 'article')).find(x => String(x.id) === id);
    if (!item) return;
    card.querySelector('[data-toggle]').onclick = e => {
      if (e.target.closest('input,button,a')) return;
      ui.open.has(id) ? ui.open.delete(id) : ui.open.add(id); render();
    };
    const done = card.querySelector('[data-done]'); if (done) done.onclick = () => markDone(item, card);
    const del = card.querySelector('[data-del]'); if (del) del.onclick = () => removeTask(item, card);
    const hide = card.querySelector('[data-hide]'); if (hide) hide.onclick = () => hideItem(item, card);
    const rep = card.querySelector('[data-reply]'); if (rep) rep.onclick = () => openReply(item);
    card.querySelectorAll('[data-score]').forEach(inp => {
      inp.onfocus = () => post({ type: 'hold', on: true });
      inp.onblur = () => post({ type: 'hold', on: false });
      inp.onkeydown = e => { if (e.key === 'Enter') saveScore(item, inp.dataset.score, inp.value, inp); };
    });
    card.querySelectorAll('[data-skip]').forEach(b => b.onclick = () => skipMakeup(item, b.dataset.skip));
    card.querySelectorAll('[data-unsched]').forEach(b => b.onclick = () => unschedule(item, b.dataset.unsched));
    card.querySelectorAll('[data-mkdone]').forEach(b => b.onclick = () => makeupDone(item, b.dataset.mkdone, card));
  });
}

const leave = card => new Promise(r => { card.classList.add('leaving'); setTimeout(r, 320); });
async function markDone(item, card) {
  await leave(card);
  const raw = S.items.find(x => x.id === item.id);
  S.items = S.items.filter(x => x.id !== item.id); render();
  const at = new Date().toISOString();
  await write(db => db.from('desk_items').update({ done: true, done_at: at, updated_at: at }).eq('id', item.id));
  toast(item.kind === 'email' ? '已完成，下次整理时会在 Gmail 标为已读' : '已完成', async () => {
    S.items.push(raw); render();
    await write(db => db.from('desk_items').update({ done: false, done_at: null }).eq('id', item.id));
  });
}
async function removeTask(item, card) {
  await leave(card);
  const raw = S.items.find(x => x.id === item.id);
  S.items = S.items.filter(x => x.id !== item.id); render();
  await write(db => db.from('desk_items').delete().eq('id', item.id));
  toast('已删除', async () => { S.items.push(raw); render(); await write(db => db.from('desk_items').insert(raw)); });
}
async function hideItem(item, card) {
  await leave(card);
  S.items = S.items.filter(x => x.id !== item.id); render();
  await write(db => db.from('desk_items').update({ hidden: true, updated_at: new Date().toISOString() }).eq('id', item.id));
  toast('不再显示', async () => { await write(db => db.from('desk_items').update({ hidden: false }).eq('id', item.id)); await loadDesk(); render(); });
}
async function saveScore(mk, sid, text, inp) {
  const row = L.makeupCell(mk.item, sid, term(), text);
  if (!row) { inp.style.borderColor = 'var(--red)'; toast('看不懂这个分数'); return; }
  const prev = S.exams.find(e => e.student_id === sid && e.term === row.term && e.name === row.name);
  S.exams = S.exams.filter(e => e !== prev).concat({ ...row, updated_at: new Date().toISOString() });
  const idx = [...document.querySelectorAll(`.card[data-id="${CSS.escape(mk.id)}"] [data-score]`)].indexOf(inp);
  render();
  // 光标跳到下一个人，连着录
  const next = document.querySelectorAll(`.card[data-id="${CSS.escape(mk.id)}"] [data-score]`)[Math.max(0, idx)];
  if (next) next.focus();
  await write(db => db.from('cls_exams').upsert(row, { onConflict: 'student_id,term,name' }));
  const s = stuById(sid);
  toast(`已录 ${s ? s.name : sid} ${mk.item.name} ${row.raw} → ${row.grade}`, async () => {
    S.exams = S.exams.filter(e => !(e.student_id === sid && e.term === row.term && e.name === row.name));
    if (prev) S.exams.push(prev);
    render();
    if (prev) await write(db => db.from('cls_exams').upsert(prev, { onConflict: 'student_id,term,name' }));
    else await write(db => db.from('cls_exams').delete().eq('student_id', sid).eq('term', row.term).eq('name', row.name));
  });
}
async function skipMakeup(mk, sid) {
  const ex = exemptCfg(); const key = `${sid}|${mk.item.name}`;
  const next = { ...ex, items: [...new Set([...(ex.items || []), key])] };
  await setState('makeup_exempt', next); render();
  const s = stuById(sid);
  toast(`${s ? s.name : sid} 的${mk.item.name}不用补`, async () => { await setState('makeup_exempt', ex); render(); });
}

// ---------- 回复邮件：写要点 → 云端起草 → 她改好 → 确认两次 → 发出 ----------
const SIGN = 'Lynn Ling\nChinese teacher';
const QUICK = ['可以，没问题', '收到，谢谢', '我确认一下再回复你', '请来找我当面谈'];
const isActive = c => c && (c.status === 'pending' || c.status === 'running');
function replyState(itemId) {
  const cs = S.cmds.filter(c => c.item_id === itemId).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const last = cs[cs.length - 1];
  const draft = [...cs].reverse().find(c => c.kind === 'draft' && c.status === 'done');
  if (!last) return { stage: 'write' };
  if (isActive(last)) return { stage: last.kind === 'draft' ? 'drafting' : 'sending', cmd: last, draft };
  if (last.kind === 'send' && last.status === 'done') return { stage: 'sent', cmd: last };
  if (last.status === 'failed') {
    return last.kind === 'send' && draft ? { stage: 'review', draft, error: last.result }
      : { stage: 'write', error: last.result || '没成功', instruction: last.instruction };
  }
  return { stage: 'review', draft: last };
}
function draftsLink(item) {
  let au = ''; try { au = new URL(item.url).searchParams.get('authuser') || ''; } catch (e) { /* 没有链接 */ }
  return `https://mail.google.com/mail/${au ? '?authuser=' + encodeURIComponent(au) : 'u/0/'}#drafts`;
}
function openReply(item) {
  ui.reply = { item, edit: null, instr: null, confirm: false };
  renderReply();
  const st = replyState(item.id);
  if (st.cmd && isActive(st.cmd)) pollCmd(st.cmd.id, null);
}
function renderReply() {
  const r = ui.reply; if (!r) return;
  const it = r.item, st = replyState(it.id);
  if (r.forceWrite && st.stage === 'review') st.stage = 'write';
  const head = `<h4>回复：${h(it.title)}</h4><div class="hint">${h(it.sender || '')}${it.url ? ` · <a href="${h(it.url)}" target="_blank" rel="noopener">看原邮件</a>` : ''}</div>`;
  const err = st.error ? `<div class="rp-err">上次没成功：${h(st.error)}</div>` : '';
  let body = '';
  if (st.stage === 'write') {
    const prev = r.instr ?? st.instruction ?? '';
    body = `${err}<div class="hint">要点用中文写就行。Claude 写成英文、带签名，先出草稿给你看，你确认了才发。</div>
      <div class="chips">${QUICK.map(q => `<button data-q="${h(q)}">${h(q)}</button>`).join('')}</div>
      <textarea id="rpIn" rows="4" placeholder="比如：可以，今天之内交就行">${h(prev)}</textarea>
      <div class="row rp-btns"><button class="pri" id="rpGo">起草</button>${r.forceWrite ? '<button id="rpBack">回到草稿</button>' : ''}</div>`;
  } else if (st.stage === 'drafting' || st.stage === 'sending') {
    body = `<div class="rp-wait"><span class="spin"></span>${st.stage === 'drafting' ? '正在起草，一般 1–2 分钟。可以先关掉，好了卡片上会标「草稿好了」。' : '正在发送…'}</div>`;
  } else if (st.stage === 'review') {
    const d = st.draft;
    const text = r.edit ?? d.draft_body ?? '';
    body = `${err}<div class="rp-meta"><div><b>收件人</b>${h((d.draft_to || []).join(', ') || '—')}</div>${(d.draft_cc || []).length ? `<div><b>抄送</b>${h(d.draft_cc.join(', '))}</div>` : ''}<div><b>主题</b>${h(d.draft_subject || '')}</div></div>
      <textarea id="rpBody" rows="10">${h(text)}</textarea>
      <div class="row rp-btns"><button class="pri" id="rpSend">${r.confirm ? `再点一次：发给 ${h((d.draft_to || [])[0] || '')}` : '确认发送'}</button><button id="rpRedo">重写</button>
        <a href="${h(draftsLink(it))}" target="_blank" rel="noopener">在 Gmail 里看草稿</a></div>
      <div class="hint">可以直接在框里改，发出去的就是框里这段。</div>`;
  } else {
    body = `<div class="rp-wait">已发出 ✓</div>`;
  }
  sheet(`<section class="rp">${head}${body}</section>`);
  const box = $('#sheet');
  box.querySelectorAll('[data-q]').forEach(b => b.onclick = () => { const t = $('#rpIn'); t.value = t.value ? t.value + '；' + b.dataset.q : b.dataset.q; t.focus(); });
  if ($('#rpGo')) $('#rpGo').onclick = () => {
    const t = $('#rpIn').value.trim(); if (!t) { toast('先写一句你想怎么回'); return; }
    r.instr = t; r.forceWrite = false; r.edit = null; sendCmd(it, 'draft', t, null);
  };
  if ($('#rpBack')) $('#rpBack').onclick = () => { r.forceWrite = false; renderReply(); };
  if ($('#rpRedo')) $('#rpRedo').onclick = () => { r.edit = $('#rpBody').value; r.forceWrite = true; r.confirm = false; renderReply(); };
  if ($('#rpBody')) $('#rpBody').oninput = e => { r.edit = e.target.value; if (r.confirm) { r.confirm = false; $('#rpSend').textContent = '确认发送'; } };
  if ($('#rpSend')) $('#rpSend').onclick = () => {
    const text = $('#rpBody').value.trim(); if (!text) { toast('正文是空的'); return; }
    if (!r.confirm) { r.edit = text; r.confirm = true; renderReply(); clearTimeout(r.ct); r.ct = setTimeout(() => { if (r.confirm) { r.confirm = false; if (ui.reply === r && $('#rpSend')) renderReply(); } }, 5000); return; }
    r.confirm = false; sendCmd(it, 'send', text, st.draft.id);
  };
}
const CMD_ERR = { busy: '上一条还在处理，等它好了再来', not_configured: '回复通道还没接上（要在 Supabase 跑一次设置）', no_draft: '草稿找不到了，重写一次', not_email: '这条不是邮件', empty: '先写点内容' };
async function sendCmd(item, kind, text, parent) {
  const local = { id: 'local-' + Date.now(), item_id: item.id, kind, status: 'pending', instruction: kind === 'draft' ? text : null, body: kind === 'send' ? text : null, parent_id: parent, created_at: new Date().toISOString() };
  if (DEV) {   // 本地预览：假装云端干完了
    S.cmds.push(local); renderReply(); render();
    setTimeout(() => {
      if (kind === 'draft') Object.assign(local, { status: 'done', draft_id: 'r-dev', draft_to: ['someone@xs.edu.ph'], draft_subject: 'Re: ' + item.title, draft_body: `Dear ${item.sender || 'Sir/Madam'},\n\n(Dev preview draft for: ${text})\n\nBest regards,\n${SIGN}` });
      else { local.status = 'done'; S.items = S.items.filter(x => x.id !== item.id); }
      if (ui.reply && ui.reply.item.id === item.id && !$('#sheet').hidden) renderReply();
      render(); if (kind === 'send') { toast('已发出'); setTimeout(closeSheet, 1200); }
    }, 2500);
    return;
  }
  try {
    const db = await sb();
    const { data, error } = await db.rpc('desk_cmd_create', { p_item: item.id, p_kind: kind, p_text: text, p_parent: parent });
    if (error) throw error;
    if (!data.ok) { toast(CMD_ERR[data.reason] || data.reason); return; }
    S.cmds.push({ ...local, id: data.id, request_id: data.request_id });
    renderReply(); render();
    pollCmd(data.id, data.request_id);
  } catch (e) { toast('没发出去：' + (e.message || e)); }
}
const polling = new Set();
// 先确认云端接住了请求；没接住就当场作废并说原因，不让它挂着。返回 true = 不用再查了
async function receiveCheck(db, id, rid, t0) {
  const { data } = await db.rpc('desk_run_check', { p_request_id: rid });
  if (data && data.state === 'failed') {
    const why = { 401: '口令失效了，要在 Routine 页面重新生成', 400: 'Routine 可能被暂停了', 403: '云端用不了（订阅到期？）', 429: '这一小时点太多次了' }[data.status] || `${data.status || ''} ${data.message || ''}`.trim();
    await db.rpc('desk_cmd_cancel', { p_id: id, p_reason: '云端没接住：' + why });
  }
  return !!(data && data.state !== 'pending') || Date.now() - t0 > 60000;
}
async function pollCmd(id, rid, t0 = Date.now()) {
  if (DEV || polling.has(id)) return;
  polling.add(id);
  const db = await sb();
  let checked = !rid;
  const step = async () => {
    try {
      // 先确认云端接住了请求；没接住就当场作废并说原因，不让它挂着
      if (!checked && Date.now() - t0 > 4000) checked = await receiveCheck(db, id, rid, t0);
      const { data: rows } = await db.from('desk_commands').select('*').eq('id', id);
      const c = rows && rows[0];
      if (c) S.cmds = S.cmds.filter(x => x.id !== id).concat(c);
      const showing = ui.reply && c && ui.reply.item.id === c.item_id && !$('#sheet').hidden;
      if (c && isActive(c) && Date.now() - t0 < 12 * 60000) { setTimeout(step, 5000); return; }
      polling.delete(id);
      if (c && c.kind === 'send' && c.status === 'done') {
        S.items = S.items.filter(x => x.id !== c.item_id);
        toast('已发出'); if (showing) setTimeout(closeSheet, 1200);
      } else if (c && c.kind === 'draft' && c.status === 'done' && !showing) toast('草稿好了，点卡片上的「回复」看');
      else if (c && c.status === 'failed' && !showing) toast('回复没成功：' + (c.result || ''));
      if (showing) renderReply();
      if ($('#sheet').hidden || showing) render();
    } catch (e) { polling.delete(id); console.error(e); }
  };
  setTimeout(step, 4000);
}

// ---------- 指令框「交给 Claude」 ----------
// 她写一句话 → 云端只读（翻邮件、对名单），回一个「打算怎么做」的清单 → 她勾选、确认 → 面板自己写待办 / 补考日期；
// 要动 Google 日历的部分再交给云端（apply）。确认之前什么都不改。
const ASK_ERR = { ...CMD_ERR, busy: 'Claude 还在处理上一条，等它好了再来', not_configured: '指令通道还没接上（要在 Supabase 跑一次设置）' };
const lastOf = kind => S.cmds.filter(c => c.kind === kind).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).pop();
const askSeen = id => (S.state.ask_seen_ids || []).includes(id);
const markAskSeen = id => setState('ask_seen_ids', [id, ...(S.state.ask_seen_ids || []).filter(x => x !== id)].slice(0, 20));
const clip = (t, n) => { t = String(t || ''); return t.length > n ? t.slice(0, n) + '…' : t; };
const reHM = /^(\d{1,2}):(\d{2})$/;
const normHM = t => { const m = reHM.exec(t || ''); return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };
const dayText = (date, time) => { const d = new Date(date + 'T00:00:00'); return `${d.getMonth() + 1}/${d.getDate()} 周${WD[d.getDay()]}${time ? ' ' + time : ''}`; };

// 交给云端的上下文：现在的补考名单（含已排的日期）、面板上的待办，和「现在几点」
function askContext(now = new Date()) {
  const sched = S.state.makeup_sched || {};
  const makeups = [];
  currentMakeups(now).forEach(m => m.students.forEach(s => {
    const key = `${s.id}|${m.item.name}`;
    makeups.push({ key, name: s.name, eng_name: s.eng_name || '', class: m.className, num: s.num ?? null, item: m.item.name, scheduled: sched[key] || null });
  }));
  // 花名册：邮件里约了、但补考清单里没有的人，云端靠它把发件人对上学号
  const live = new Set(S.classes.filter(c => !(S.settings.tucked_classes || []).includes(c.id)).map(c => c.id));
  const tracks = S.settings.gb_track || {};
  const students = S.students.filter(st => st.active !== false && (live.has(st.class_id) || tracks[st.id] === 'xce'))
    .map(st => ({ id: st.id, name: st.name, eng_name: st.eng_name || '', class: clsName(st.class_id), num: st.num ?? null }));
  const items = S.items.filter(x => (x.kind === 'task' || x.kind === 'email') && !x.done).slice(0, 80)
    .map(x => ({ id: x.id, kind: x.kind, title: x.title, due: x.due_at || null, sender: x.sender || null }));
  const off = -now.getTimezoneOffset(), p2 = n => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return { now: `${L.ymd(now)}T${hm(now)}${off >= 0 ? '+' : '-'}${p2(off / 60)}:${p2(off % 60)}`, weekday: '周' + WD[now.getDay()], grade_deadline: (S.state.makeup || {}).deadline || null, makeups, students, items };
}

// 清单里的补考指的是谁、哪项：优先补考清单；不在清单里的（邮件约了、成绩簿里还没有）按「学号|考核项」从花名册认
function makeupRef(c, key) {
  const m = ((c.context || {}).makeups || []).find(x => x.key === key);
  if (m) return m;
  const i = String(key || '').indexOf('|'); if (i <= 0) return null;
  const st = stuById(key.slice(0, i)), item = key.slice(i + 1).trim();
  return st && item ? { key, name: st.name, class: clsName(st.class_id), item, extra: true } : null;
}
// 云端回来的清单 → 能显示、能勾的行；对不上现在面板的（人已经录了分、待办已经没了、类型不认识）标出来不让勾
function planRows(c) {
  const known = new Map(((c.context || {}).makeups || []).map(m => [m.key, m]));
  const live = new Set(currentMakeups().flatMap(m => m.students.map(s => `${s.id}|${m.item.name}`)));
  const scored = key => { const i = key.indexOf('|'); return S.exams.some(e => e.student_id === key.slice(0, i) && e.term === term() && e.name === key.slice(i + 1) && (e.raw != null && e.raw !== '' || e.score != null || e.grade)); };
  return (Array.isArray(c.plan) ? c.plan : []).map((a, i) => {
    a = a || {}; let text = '', bad = '';
    if (a.type === 'makeup_date') {
      const m = makeupRef(c, a.key); const okDate = /^\d{4}-\d{2}-\d{2}$/.test(a.date || '') && !isNaN(new Date(a.date + 'T00:00:00'));
      text = `补考 · ${m ? m.name : a.student || '?'} · ${m ? m.class + ' ' + m.item : a.item || ''} → ${okDate ? dayText(a.date, normHM(a.time)) : '日期看不懂'}${a.note ? ' · ' + a.note : ''}${m && m.extra ? '（成绩簿里还没有这项，按邮件排）' : ''}`;
      if (!m) bad = '对不上是哪个学生';
      else if (m.extra ? scored(a.key) : !live.has(a.key)) bad = '已经录过分了';
      else if (!okDate) bad = '日期看不懂';
    } else if (a.type === 'todo') {
      const due = a.due && !isNaN(new Date(a.due)) ? new Date(a.due) : null;
      text = `加待办：${a.title || ''}${due ? '（' + L.dueLabel(due) + '）' : ''}${a.weight === 'high' ? ' · 重要' : ''}`;
      if (!String(a.title || '').trim()) bad = '内容是空的';
    } else if (a.type === 'done') {
      const it = S.items.find(x => x.id === a.item_id);
      text = `标完成：${it ? it.title : a.title || '?'}`;
      if (!it) bad = '这条已经不在面板上';
    } else { text = a.summary || a.title || String(a.type || '?'); bad = '面板还做不了这种'; }
    return { i, a, text, why: a.evidence || '', src: a.source, bad };
  });
}

function askState() {
  const ask = lastOf('ask'), ap = lastOf('apply');
  if (ap && isActive(ap)) return { stage: 'applying', cmd: ap };
  if (ask && isActive(ask)) return { stage: 'thinking', cmd: ask };
  if (ap && ap.status === 'failed' && !askSeen(ap.id) && (!ask || String(ap.created_at) > String(ask.created_at))) return { stage: 'apfail', cmd: ap };
  if (!ask || askSeen(ask.id)) return { stage: 'idle', cmd: ask };
  if (ask.status === 'failed') return { stage: 'failed', cmd: ask };
  return { stage: planRows(ask).length ? 'plan' : 'answer', cmd: ask };
}

function renderAskBar() {
  const bar = $('#askBar'); if (!bar) return;
  const st = askState(), c = st.cmd;
  const q = c && c.kind === 'ask' ? `「${h(clip(c.instruction, 22))}」` : '';
  const n = st.stage === 'plan' ? planRows(c).filter(r => !r.bad).length : 0;
  const html = {
    thinking: `<span class="spin"></span><span>Claude 在处理${q}…</span>`,
    applying: `<span class="spin"></span><span>正在写进 Google 日历…</span>`,
    plan: `<span class="dot"></span><span>Claude 想好了${q}${n ? `：${n} 项等你确认` : ''}</span><b>看看</b>`,
    answer: `<span class="dot"></span><span>Claude 回复了${q}</span><b>看看</b>`,
    failed: `<span class="dot err"></span><span>没办成${q}</span><b>看看</b>`,
    apfail: `<span class="dot err"></span><span>日历没写成</span><b>看看</b>`,
  }[st.stage];
  bar.hidden = !html; bar.innerHTML = html || '';
  document.body.classList.toggle('asking', !!html);   // 手机上底栏变高，猫猫按钮跟着往上挪
  bar.onclick = html ? openAsk : null;
  if (c && isActive(c) && !polling.has(c.id)) pollAsk(c.id, null);
}

function openAsk() { ui.askSel = null; renderAsk(); }
function renderAsk() {
  const st = askState(), c = st.cmd;
  const quote = c && c.kind === 'ask' && c.instruction ? `<div class="ask-q">${h(c.instruction)}</div>` : '';
  let body = '';
  if (st.stage === 'thinking') body = `${quote}<div class="rp-wait"><span class="spin"></span>Claude 在翻邮件、对名单，一般 1–2 分钟。可以先关掉，好了底下会提示。</div>`;
  else if (st.stage === 'applying') body = `<div class="rp-wait"><span class="spin"></span>正在写进 Google 日历…</div>`;
  else if (st.stage === 'plan' || st.stage === 'answer') {
    const rows = planRows(c);
    if (!ui.askSel) ui.askSel = new Set(rows.filter(r => !r.bad).map(r => r.i));
    const ans = c.result ? `<div class="ask-a">${h(c.result)}</div>` : '';
    body = !rows.length ? `${quote}${ans}<div class="row rp-btns"><button class="pri" id="askNo">好的</button></div>`
      : `${quote}${ans}<div class="plan">${rows.map(r => `<label class="pl${r.bad ? ' bad' : ''}"><input type="checkbox" data-pi="${r.i}" ${r.bad ? 'disabled' : ui.askSel.has(r.i) ? 'checked' : ''}><span><b>${h(r.text)}</b>${r.bad ? `<em>${h(r.bad)}</em>` : ''}${r.why ? `<small>${r.src === 'email' ? '邮件：' : r.src === 'lynn' ? '你说的：' : ''}${h(r.why)}</small>` : ''}</span></label>`).join('')}</div>
        ${rows.some(r => r.a.type === 'makeup_date') ? '<div class="hint">补考日期确认后写进面板，同时在你的 Google 日历上建一条（不邀请任何人）。</div>' : ''}
        <div class="row rp-btns"><button class="pri" id="askOk">确认 ${ui.askSel.size} 项</button><button id="askNo">算了</button></div>`;
  } else if (st.stage === 'failed') body = `${quote}<div class="rp-err">没办成：${h(c.result || '原因不明')}</div><div class="row rp-btns"><button class="pri" id="askRetry">改一下再问</button><button id="askNo">算了</button></div>`;
  else if (st.stage === 'apfail') body = `<div class="rp-err">日历没写成：${h(c.result || '原因不明')}</div><div class="hint">面板上的补考日期已经排好了，只是日历里没有。想补的话，再交给 Claude 一句「把排好的补考写进日历」。</div><div class="row rp-btns"><button class="pri" id="askNo">知道了</button></div>`;
  else body = `<div class="hint">在底下的框里写一句要做的事，点「交给 Claude」。比如：把最近要补考的人排上日期。</div>`;
  sheet(`<section class="rp ask"><h4>交给 Claude</h4>${body}</section>`);
  const box = $('#sheet');
  box.querySelectorAll('[data-pi]').forEach(cb => cb.onchange = () => {
    cb.checked ? ui.askSel.add(+cb.dataset.pi) : ui.askSel.delete(+cb.dataset.pi);
    $('#askOk').textContent = `确认 ${ui.askSel.size} 项`;
  });
  if ($('#askOk')) $('#askOk').onclick = () => {
    const rows = planRows(c).filter(r => !r.bad && ui.askSel.has(r.i));
    if (!rows.length) { toast('一项都没勾'); return; }
    applyPlan(c, rows);
  };
  if ($('#askNo')) $('#askNo').onclick = async () => { closeSheet(); if (c) await markAskSeen(c.id); render(); };
  if ($('#askRetry')) $('#askRetry').onclick = async () => { closeSheet(); await markAskSeen(c.id); render(); const inp = $('#addInput'); inp.value = c.instruction || ''; inp.focus(); };
}

async function applyPlan(c, rows) {
  const sched = { ...(S.state.makeup_sched || {}) };
  const ctxM = new Map(((c.context || {}).makeups || []).map(m => [m.key, m]));
  const calendar = []; let nT = 0, nD = 0, nM = 0;
  try {
    for (const { a } of rows) {
      if (a.type === 'todo') {
        const due = a.due && !isNaN(new Date(a.due)) ? new Date(a.due) : null;
        const row = { id: crypto.randomUUID(), kind: 'task', title: String(a.title).trim().slice(0, 200), weight: a.weight === 'high' ? 'high' : 'normal', due_at: due ? due.toISOString() : null, created_at: new Date().toISOString() };
        await write(db => db.from('desk_items').insert({ ...row, done: false, hidden: false }));
        S.items.push(row); nT++;
      } else if (a.type === 'done') {
        const at = new Date().toISOString();
        await write(db => db.from('desk_items').update({ done: true, done_at: at, updated_at: at }).eq('id', a.item_id));
        S.items = S.items.filter(x => x.id !== a.item_id); nD++;
      } else if (a.type === 'makeup_date') {
        const m = ctxM.get(a.key) || makeupRef(c, a.key), prev = sched[a.key] || {}, time = normHM(a.time);
        const note = String(a.note || '').slice(0, 40);
        sched[a.key] = { date: a.date, time, note, source: a.source === 'email' ? 'email' : 'lynn', cal_id: prev.cal_id || null, set_at: new Date().toISOString() };
        calendar.push({ key: a.key, op: prev.cal_id ? 'update' : 'create', cal_id: prev.cal_id || null, title: `补考 · ${m.name}（${m.class} ${m.item}）`, date: a.date, time, note });
        nM++;
      }
    }
    if (nM) await setState('makeup_sched', sched);
  } catch (e) { render(); return; }   // write 已经提示了「没存上」
  await markAskSeen(c.id);
  closeSheet(); render();
  const parts = [nM && `排好 ${nM} 人补考`, nT && `加了 ${nT} 条待办`, nD && `标完成 ${nD} 条`].filter(Boolean).join('，') || '没有改动';
  if (calendar.length) { toast(parts + '，正在写进日历'); await sendApply(calendar, c.id); }
  else toast(parts);
}

async function sendAsk(text) {
  const ctx = askContext();
  const local = { id: 'local-' + Date.now(), kind: 'ask', status: 'pending', instruction: text, context: ctx, created_at: new Date().toISOString() };
  if (DEV) {   // 本地预览：假装云端想好了
    S.cmds.push(local); render();
    setTimeout(() => {
      const m = ctx.makeups[0], d2 = L.ymd(new Date(Date.now() + 2 * 86400000));
      Object.assign(local, { status: 'done', result: `在邮件里找到 ${m ? 1 : 0} 人的约定；其余的没找到，没排。`, plan: [
        m && { type: 'makeup_date', key: m.key, date: d2, time: '12:10', note: '午休', source: 'email', evidence: `${m.name} 12/15 回信：Wednesday lunch works` },
        ctx.makeups[1] && { type: 'makeup_date', key: ctx.makeups[1].key, date: L.ymd(new Date()), note: '放学后', source: 'lynn', evidence: '指令里说今天放学后' },
        { type: 'todo', title: '打印补考卷', due: L.endOfDay(new Date(Date.now() + 86400000)).toISOString(), weight: 'normal', source: 'lynn' },
        ctx.students[0] && { type: 'makeup_date', key: `${ctx.students[0].id}|MT`, date: d2, note: '午休', source: 'email', evidence: `${ctx.students[0].name} 12/15 回信：MT Wednesday（成绩簿里还没有）` },
        { type: 'makeup_date', key: 'ghost|X', student: '已录分的人', item: '听写2', date: d2 },
      ].filter(Boolean) });
      if ($('#sheet .ask') && !$('#sheet').hidden) renderAsk(); else toast('Claude 想好了', openAsk, '看看');
      render();
    }, 2500);
    return true;
  }
  try {
    const db = await sb();
    const { data, error } = await db.rpc('desk_cmd_ask', { p_kind: 'ask', p_text: text, p_context: ctx });
    if (error) throw error;
    if (!data.ok) { toast(ASK_ERR[data.reason] || data.reason); return false; }
    S.cmds.push({ ...local, id: data.id, request_id: data.request_id });
    render(); pollAsk(data.id, data.request_id);
    return true;
  } catch (e) { toast('没发出去：' + (e.message || e)); return false; }
}

async function sendApply(calendar, parent) {
  if (DEV) {
    const local = { id: 'local-ap' + Date.now(), kind: 'apply', status: 'running', parent_id: parent, created_at: new Date().toISOString() };
    S.cmds.push(local); render();
    setTimeout(() => {
      const sc = { ...(S.state.makeup_sched || {}) };
      calendar.forEach(x => { if (sc[x.key]) sc[x.key] = { ...sc[x.key], cal_id: x.op === 'delete' ? null : 'dev-ev-' + x.key }; });
      S.state.makeup_sched = sc; local.status = 'done'; render(); toast(calendar[0].op === 'delete' ? '日历里那条删掉了' : '已写进日历');
    }, 2000);
    return;
  }
  try {
    const db = await sb();
    const { data, error } = await db.rpc('desk_cmd_ask', { p_kind: 'apply', p_text: '日历：' + calendar.map(x => `${x.op} ${x.title}`).join('；'), p_context: { calendar }, p_parent: parent });
    if (error) throw error;
    if (!data.ok) { toast('日历没动：' + (ASK_ERR[data.reason] || data.reason)); return; }
    S.cmds.push({ id: data.id, kind: 'apply', status: 'pending', parent_id: parent, created_at: new Date().toISOString() });
    render(); pollAsk(data.id, data.request_id);
  } catch (e) { toast('日历没动：' + (e.message || e)); }
}

async function pollAsk(id, rid, t0 = Date.now()) {
  if (DEV || polling.has(id)) return;
  polling.add(id);
  const db = await sb();
  let checked = !rid;
  const step = async () => {
    try {
      if (!checked && Date.now() - t0 > 4000) checked = await receiveCheck(db, id, rid, t0);
      const { data: rows } = await db.from('desk_commands').select('*').eq('id', id);
      const c = rows && rows[0];
      if (c) S.cmds = S.cmds.filter(x => x.id !== id).concat(c);
      if (c && isActive(c) && Date.now() - t0 < 12 * 60000) { setTimeout(step, 5000); return; }
      polling.delete(id);
      const showing = !!$('#sheet .ask') && !$('#sheet').hidden;
      if (c && c.kind === 'apply') {
        await loadDesk();   // 日历事件 id 回填在 desk_state 里
        if (c.status === 'done') toast(c.result || '日历写好了');
      } else if (c && !showing) {
        c.status === 'failed' ? toast('没办成：' + clip(c.result, 40), openAsk, '看看') : toast('Claude 想好了', openAsk, '看看');
      }
      if (showing) renderAsk();
      if ($('#sheet').hidden || showing) render();
    } catch (e) { polling.delete(id); console.error(e); }
  };
  setTimeout(step, 4000);
}

// 成绩簿里还没有这一项的补考：补完了就从面板拿掉（日历里那条留作记录）
async function makeupDone(mk, sid, card) {
  const key = `${sid}|${mk.item.name}`;
  const prev = S.state.makeup_sched || {}; if (!prev[key]) return;
  await leave(card);
  const next = { ...prev }; delete next[key];
  await setState('makeup_sched', next); render();
  const s = stuById(sid);
  toast(`${s ? s.name : sid} 的${mk.item.name}补完了（记得之后在成绩簿录分）`, async () => { await setState('makeup_sched', prev); render(); });
}
async function unschedule(mk, sid) {
  const key = `${sid}|${mk.item.name}`;
  const prev = S.state.makeup_sched || {}, x = prev[key]; if (!x) return;
  const next = { ...prev }; delete next[key];
  await setState('makeup_sched', next); render();
  const s = stuById(sid), who = s ? s.name : sid;
  if (x.cal_id) { toast(`${who} 的补考日期取消了，正在删日历里那条`); await sendApply([{ key, op: 'delete', cal_id: x.cal_id, title: `补考 · ${who}（${mk.className} ${mk.item.name}）` }], null); }
  else toast(`${who} 的补考日期取消了`, async () => { await setState('makeup_sched', prev); render(); });
}

// ---------- 胶囊 ----------
function updatePill(quads, now) {
  const red = quads.q1;
  const seen = new Set(ls.get('desk_seen_q1', []));
  const unseen = red.filter(x => !seen.has(String(x.id)));
  const { evs, day } = timelineEvents(now);
  const next = evs.find(e => +e.end > +now);
  const schoolDay = now.getDay() >= 1 && now.getDay() <= 5 && !/HOLIDAY|BREAK|NON.?WORKING/i.test(day.note);
  const st = L.staleness((S.state.last_run || {}).at, now);
  let text;
  if (!DEV && st.stale) text = '⚠ ' + st.text;
  else if (next) { const cur = +next.start <= +now; text = `${cur ? '正在' : '下节'} ${next.title} ${hm(next.start)}${next.room ? ' ' + next.room : ''}`; }
  else if (!day.day && schoolDay && now.getHours() < 16) text = '今天 Day 几还没设';
  else text = evs.length ? '今天的课上完了' : '今天没有课';
  if (red.length) text = `${red.length} 件今天必须 · ` + text;
  $('#pillText').textContent = text;
  const pill = $('#pillInner');
  pill.className = 'pill' + (red.length ? ' red' : !DEV && st.stale ? ' stale' : '') + (unseen.length ? ' flash' : '');
  post({ type: 'state', text, red: red.length, flash: unseen.length > 0 });
  // 新出现的「今天必须」或 10 分钟内开始的课/会：让胶囊自己弹开几秒
  const known = new Set(ls.get('desk_known_q1', []));
  const fresh = red.filter(x => !known.has(String(x.id)));
  ls.set('desk_known_q1', red.map(x => String(x.id)));
  const peeked = new Set(ls.get('desk_peeked_ev', []));
  const soon = evs.find(e => +e.start > +now && +e.start - +now <= 10 * 60000 && !peeked.has(e.id));
  if (soon) ls.set('desk_peeked_ev', [...peeked, soon.id].slice(-50));
  if (CAPSULE && ui.view === 'pill' && (fresh.length && known.size || soon)) post({ type: 'peek', seconds: 6 });
  if (ui.view === 'panel') markSeen(red);
}
let seenTimer = null;
function markSeen(red) {
  clearTimeout(seenTimer);
  seenTimer = setTimeout(() => { ls.set('desk_seen_q1', red.map(x => String(x.id))); if (lastQuads) updatePillOnly(); }, 1500);
}
function updatePillOnly() { const p = $('#pillInner'); p.classList.remove('flash'); post({ type: 'state', text: $('#pillText').textContent, red: lastQuads.q1.length, flash: false }); }
// Swift 调用：切换视图
window.deskSetView = v => {
  ui.view = v; document.body.dataset.view = v;
  if (v === 'panel' && lastQuads) markSeen(lastQuads.q1);
  if (v === 'panel') refresh();
};
$('#pill').onclick = () => post({ type: 'open' });
window.deskRefresh = () => { coreAt = 0; return refresh(); };   // Mac 醒来时 Swift 调

// ---------- 中间按钮：马上整理 ----------
$('#runBtn').onclick = async () => {
  const btn = $('#runBtn');
  btn.classList.add('spin');
  await refresh(false);
  render({ fly: true });
  setTimeout(() => btn.classList.remove('spin'), 700);
  if (DEV) { toast('本地预览：不会真的去跑邮件整理'); return; }
  try {
    const db = await sb();
    const { data, error } = await db.rpc('desk_run_now');
    if (error) throw error;
    if (!data.ok) { toast('已按最新日期重新分好。云端整理还没接上，邮件仍按每小时自动更新'); return; }
    const since = (S.state.last_run || {}).at;
    ui.running = { since, until: Date.now() + 10 * 60000, rid: data.request_id || null, tries: 0 };
    btn.classList.add('busy');
    toast(data.throttled ? '刚刚已经在整理了，稍等几分钟' : '已经叫云端去整理邮件了，大概 3–5 分钟，新邮件会自己飞进来');
    if (ui.running.rid) setTimeout(checkFire, 4000); else watchRun();
  } catch (e) { toast('触发失败：' + (e.message || e)); }
};
// 先确认云端接住了请求（几秒内有结果），再慢慢等它整理完
async function checkFire() {
  const run = ui.running;
  if (!run) return;
  try {
    const db = await sb();
    const { data, error } = await db.rpc('desk_run_check', { p_request_id: run.rid });
    if (error) throw error;
    if (data.state === 'pending' && ++run.tries < 8) { setTimeout(checkFire, 5000); return; }
    if (data.state === 'failed') {
      ui.running = null; $('#runBtn').classList.remove('busy');
      const why = { 401: '口令失效了，要在 Routine 页面重新生成', 400: 'Routine 可能被暂停了', 429: '这一小时点太多次了，稍后再试' }[data.status];
      toast('云端没接住：' + (why || `${data.status || ''} ${data.message || ''}`.trim()));
      return;
    }
  } catch (e) { /* 查不到就照常等结果 */ }
  watchRun();
}
async function watchRun() {
  if (!ui.running) return;
  if (Date.now() > ui.running.until) { ui.running = null; $('#runBtn').classList.remove('busy'); toast('云端整理这次没有回音，可以稍后再点一次'); return; }
  await loadDesk();
  const at = (S.state.last_run || {}).at;
  if (at && at !== ui.running.since) {
    ui.running = null; $('#runBtn').classList.remove('busy');
    render(); toast('邮件整理完了'); return;
  }
  setTimeout(watchRun, 20000);
}

// ---------- 随手加 ----------
$('#addForm').onsubmit = async e => {
  e.preventDefault();
  const inp = $('#addInput'); const text = inp.value.trim(); if (!text) return;
  const p = L.parseTask(text);
  const row = { id: crypto.randomUUID(), kind: 'task', title: p.title, weight: p.weight, due_at: p.due ? p.due.toISOString() : null, created_at: new Date().toISOString() };
  S.items.push(row); inp.value = ''; render();
  toast(p.due ? `已加，截止 ${L.dueLabel(p.due)}` : '已加（没写日期，放进「慢慢来」）');
  await write(db => db.from('desk_items').insert({ ...row, done: false, hidden: false }));
};
$('#askBtn').onclick = async () => {
  const inp = $('#addInput'); const text = inp.value.trim();
  if (!text) { toast('先在框里写一句要 Claude 做什么'); inp.focus(); return; }
  const b = $('#askBtn'); b.disabled = true;
  if (await sendAsk(text)) { inp.value = ''; inp.blur(); }
  b.disabled = false;
};
$('#addInput').onfocus = () => post({ type: 'hold', on: true });
$('#addInput').onblur = () => post({ type: 'hold', on: false });

// ---------- Day 几 ----------
function openDayPicker() {
  const date = L.ymd(new Date());
  const d = L.dayOf(date, S.cal, S.settings.day_override);
  sheet(`<section><h4>今天（${date}）是 Day 几？</h4><div class="hint">学校日历 12 月还没填 Day 号。这里设了，课堂系统那边也一起生效。</div>
    <div class="chips">${[1, 2, 3, 4, 5, 6, 7].map(n => `<button data-day="${n}" class="${d.day === n ? 'on' : ''}">D${n}</button>`).join('')}<button data-day="0" class="${d.day === 0 ? 'on' : ''}">停课</button>${d.manual ? '<button data-day="clear">清除</button>' : ''}</div></section>`);
  $('#sheet').querySelectorAll('[data-day]').forEach(b => b.onclick = async () => {
    // 先读最新的再合并，避免盖掉课堂系统那边刚改的
    let ov = S.settings.day_override || {};
    if (!DEV) { const db = await sb(); const { data } = await db.from('cls_settings').select('value').eq('key', 'day_override').maybeSingle(); ov = (data && data.value) || {}; }
    ov = { ...ov };
    if (b.dataset.day === 'clear') { const { day, ...rest } = ov[date] || {}; if (Object.keys(rest).length) ov[date] = rest; else delete ov[date]; }
    else ov[date] = { ...(ov[date] || {}), day: +b.dataset.day };
    S.settings.day_override = ov;
    await write(db => db.from('cls_settings').upsert({ key: 'day_override', value: ov }));
    closeSheet(); render();
  });
}

// ---------- 设置 ----------
$('#setBtn').onclick = () => {
  const ex = exemptCfg();
  const mk = S.state.makeup || {};
  const names = (ex.students || []).map(id => { const s = stuById(id); return `<button data-unex="${h(id)}" title="点一下移出">${h(s ? stuLabel(s) : id)} ✕</button>`; }).join('');
  const items = (ex.items || []).map(k => { const [sid, name] = k.split('|'); const s = stuById(sid); return `<button data-unitem="${h(k)}">${h(s ? s.name : sid)} · ${h(name)} ✕</button>`; }).join('');
  sheet(`<section><h4>登分截止日</h4><div class="hint">学校发「登分系统开放」的邮件时，邮件整理会自动填上。过了这天，补考清单整个不再显示。</div>
      <div class="row"><input type="date" id="dlInput" value="${h(mk.deadline || '')}"><button id="dlSave">保存</button>${mk.deadline ? '<button id="dlClear">清空</button>' : ''}</div></section>
    <section><h4>整季不追补考的学生（${(ex.students || []).length}）</h4><div class="hint">分去别的老师班的、转学的。第一次打开时按「收起的原班里，不去 XCE、也不在现在的班上」自动算的，请核对。</div>
      <div class="chips">${names || '<span class="hint">无</span>'}</div>
      <div class="row" style="margin-top:8px"><input id="exAdd" placeholder="加一个：输入学号如 XH_3 或中文名" style="flex:1;padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg)"><button id="exAddBtn">加</button></div></section>
    <section><h4>单项不补（${(ex.items || []).length}）</h4><div class="chips">${items || '<span class="hint">无</span>'}</div></section>
    <section><h4>账号</h4><div class="row"><button id="logout">退出登录</button></div></section>`);
  const box = $('#sheet');
  box.querySelectorAll('[data-unex]').forEach(b => b.onclick = async () => { await setState('makeup_exempt', { ...ex, students: ex.students.filter(x => x !== b.dataset.unex) }); render(); $('#setBtn').onclick(); });
  box.querySelectorAll('[data-unitem]').forEach(b => b.onclick = async () => { await setState('makeup_exempt', { ...ex, items: ex.items.filter(x => x !== b.dataset.unitem) }); render(); $('#setBtn').onclick(); });
  $('#exAddBtn').onclick = async () => {
    const q = $('#exAdd').value.trim(); if (!q) return;
    const s = S.students.find(x => x.id === q) || S.students.find(x => x.name === q && x.active !== false);
    if (!s) { toast('没找到这个学生'); return; }
    await setState('makeup_exempt', { ...ex, students: [...new Set([...(ex.students || []), s.id])] }); render(); $('#setBtn').onclick();
  };
  $('#dlSave').onclick = async () => { await setState('makeup', { ...mk, deadline: $('#dlInput').value || null, source: 'manual' }); closeSheet(); render(); };
  if ($('#dlClear')) $('#dlClear').onclick = async () => { await setState('makeup', { ...mk, deadline: null }); closeSheet(); render(); };
  $('#logout').onclick = async () => { if (!DEV) { const db = await sb(); await db.auth.signOut(); } location.reload(); };
};
function sheet(html) {
  const el = $('#sheet'); el.innerHTML = `<div class="box">${html}<button class="close" id="sheetClose">关闭</button></div>`; el.hidden = false;
  post({ type: 'hold', on: true });
  $('#sheetClose').onclick = closeSheet; el.onclick = e => { if (e.target === el) closeSheet(); };
}
function closeSheet() { $('#sheet').hidden = true; post({ type: 'hold', on: false }); }

let toastTimer = null;
function toast(msg, undo, label = '撤销') {
  const t = $('#toast'); clearTimeout(toastTimer);
  t.innerHTML = `<span>${h(msg)}</span>${undo ? `<button id="undoBtn">${h(label)}</button>` : ''}`; t.hidden = false;
  if (undo) $('#undoBtn').onclick = () => { t.hidden = true; undo(); };
  toastTimer = setTimeout(() => { t.hidden = true; }, undo ? 6000 : 3500);
}

// ---------- 刷新 ----------
let coreAt = 0;
async function refresh(doRender = true) {
  try {
    if (Date.now() - coreAt > 10 * 60000) { await loadCore(); coreAt = Date.now(); }
    await loadDesk();
    // 第一次用：算出整季不追的学生，存起来（之后以存的为准）
    if (!DEV && !S.state.makeup_exempt) {
      const auto = L.initialExempt({ classes: S.classes, students: S.students, settings: S.settings });
      const yuchen = S.students.filter(s => /SHI,\s*YUCHEN/i.test(s.eng_name || '')).map(s => s.id);   // 去新加坡读书，不回来了
      await setState('makeup_exempt', { students: [...new Set([...auto, ...yuchen])], items: [], computed_at: new Date().toISOString() });
    }
    if (doRender) render();
  } catch (e) { console.error(e); post({ type: 'state', text: '⚠ 读取失败，稍后重试', red: 0, flash: false }); }
}

// ---------- 启动 ----------
async function boot() {
  if (!DEV) {
    const db = await sb();
    const { data } = await db.auth.getSession();
    if (!data.session) {
      $('#login').hidden = false; $('#pillText').textContent = '点这里登录';
      $('#login').onsubmit = async e => {
        e.preventDefault();
        const email = `${$('#u').value.trim().toLowerCase()}@${CONFIG.emailDomain}`;
        const { error } = await db.auth.signInWithPassword({ email, password: $('#p').value });
        if (error) { $('#loginErr').textContent = '用户名或密码不对'; return; }
        location.reload();
      };
      post({ type: 'state', text: '点这里登录', red: 0, flash: false });
      return;
    }
  }
  $('#desk').hidden = false;
  await refresh();
  // 正在打字（补考分数、加待办）或开着弹层时不重画，否则输到一半的东西会被冲掉
  const busy = () => !$('#sheet').hidden || (document.activeElement && document.activeElement.matches('input'));
  setInterval(() => { if (!busy()) refresh(); }, 60000);            // 每分钟看一眼新邮件 / 别处的改动
  setInterval(() => { if (!busy() && lastQuads) render(); }, 30000); // 时间轴、截止时间跟着走
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  watchForUpdate(busy);
}
boot();

// ---------- 自动换新版 ----------
// 胶囊只在开机时加载一次网页；每 15 分钟看一眼代码有没有变，变了就在「收起 / 没在打字 / 没开弹层」时自己刷新
async function codeStamp() {
  const parts = await Promise.all(['desk.js', 'desklogic.js', 'desk.css', 'desk.html'].map(f =>
    fetch(f + '?t=' + Date.now(), { cache: 'no-store' }).then(r => r.ok ? r.text() : '').catch(() => '')));
  const s = parts.join('\u0000'); let x = 5381;
  for (let i = 0; i < s.length; i++) x = (x * 33 + s.charCodeAt(i)) | 0;
  return parts.some(p => !p) ? null : `${s.length}:${x}`;   // 有一个没取到就当这次没查成，不误判
}
async function watchForUpdate(busy) {
  if (DEV) return;
  let base = await codeStamp(), pending = false;
  const idle = () => !busy() && (!CAPSULE || ui.view === 'pill' || document.hidden) && !polling.size;
  const check = async () => {
    if (!pending) {
      const now = await codeStamp();
      if (!base) { base = now; return; }
      if (now && now !== base) pending = true;
    }
    if (pending && idle()) location.reload();
  };
  setInterval(check, 15 * 60000);
  setInterval(() => { if (pending && idle()) location.reload(); }, 30000);   // 等到她收起胶囊再换
}

// ---------- 本地预览用的假数据 ----------
function devItems() {
  const now = new Date(); const at = (dd, hh = 23, mm = 59) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + dd, hh, mm).toISOString();
  const s = (S.students.find(x => x.class_id === 'G10H') || S.students[0] || {}).id;
  S.state = { last_run: { at: new Date(Date.now() - 40 * 60000).toISOString() }, makeup: { deadline: L.ymd(new Date(+now + 12 * 86400000)) }, makeup_exempt: { students: [], items: [] } };
  return [
    { id: 'da', kind: 'article', title: '猜字游戏：学生"读得懂"的时候，语境替他们补了多少', sender: '每日拓展 · 2026-12-04', detail: '先做一个小实验。下面这句话，你不用查任何东西，直接填空：\n\n他把书放在桌___。\n\n你大概会填"子"。……', created_at: new Date().toISOString() },
    { id: 'd1', kind: 'email', title: 'Submission of Q2 grades — reminder', sender: 'HS Registrar', level: 'red', weight: 'high', due_at: at(1, 17, 0), action: '把 Q2 成绩交到 Schoology', detail: '截止明天下午 5 点。', url: 'https://mail.google.com/' },
    { id: 'd2', kind: 'email', title: 'Re: absence on Monday', sender: 'Parent of 10H student', level: 'orange', weight: 'high', due_at: at(3), action: '回复家长，安排补考时间', student_ids: s ? [s] : [], url: 'https://mail.google.com/' },
    { id: 'd3', kind: 'email', title: 'Christmas program costume list', sender: 'Activities', level: 'green', weight: 'normal', due_at: at(0, 16, 0), action: '看一眼名单' },
    { id: 'd4', kind: 'task', title: '打印 9E 听写卷', weight: 'normal', due_at: at(0) },
    { id: 'd5', kind: 'task', title: '整理 G10 口语录音', weight: 'normal' },
    { id: 'd8', kind: 'meeting', title: '09E (D3 P2)（PAL 线上日）', starts_at: at(0, 8, 55), ends_at: at(0, 9, 45) },
    { id: 'd9', kind: 'meeting', title: 'DEPT MTG (D4 P1)', starts_at: at(2, 8, 0), ends_at: at(2, 8, 50) },
    { id: 'd6', kind: 'meeting', title: 'Dept meeting', starts_at: at(0, 15, 0), ends_at: at(0, 16, 0), location: 'J301' },
    { id: 'd7', kind: 'meeting', title: 'PTC briefing', starts_at: at(2, 14, 0), location: 'AVR' },
  ];
}
