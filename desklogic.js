// 桌面灵动岛的计算层：纯函数，不碰 DOM / 数据库，Node 里也能跑（migrate/test_desk.mjs）。
import { autoLetter, groupIds } from './gbcalc.js';

// ---------- 时间 ----------
const DAY = 86400000;
export const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const endOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59);
const WD = '日一二三四五六';

// ---------- 课表（11/4 起的临时班；12/18 学季结束后换回原班，到时候再填）----------
export const TIMETABLES = [{
  from: '2026-11-04', to: '2026-12-18',
  slots: {
    1: [['08:00', 'General Assembly & GROW', ''], ['10:35', '10B', 'J502'], ['14:05', '9E', 'J405']],
    2: [['08:00', '10B', 'J502'], ['10:05', '10H', 'J508']],
    3: [['08:55', '9E', 'J405']],
    4: [['08:00', '系会', ''], ['11:00', '10B', 'J502'], ['12:40', '10H', 'J508']],
    5: [['08:55', '10H', 'J508'], ['12:40', '10B', 'J502'], ['13:35', '9E', 'J405']],
    6: [['08:00', '10B', 'J502'], ['11:10', '10H', 'J508'], ['13:20', '9E', 'J405']],
    7: [['08:55', '10H', 'J508'], ['12:40', '9E', 'J405']],
  },
}];
export function classesOn(date, day) {
  const t = TIMETABLES.find(x => date >= x.from && date <= x.to);
  if (!t || !day) return [];
  return (t.slots[day] || []).map(([hm, title, room]) => {
    const [h, m] = hm.split(':').map(Number);
    const [Y, M, D] = date.split('-').map(Number);
    const start = new Date(Y, M - 1, D, h, m);
    return { kind: /^\d/.test(title) ? 'class' : 'fixed', title, room, start, end: new Date(+start + 50 * 60000) };
  });
}

// 某天是 D 几：手动覆盖 > 学校日历（与课堂系统 app.js 的 dayInfo 同一规则，只取 day/note）
export function dayOf(date, cal, overrides) {
  const ov = (overrides || {})[date] || {};
  const k = (cal && cal.days || {})[date] || {};
  const day = ov.day !== undefined ? ov.day : k.day;
  return { day: day ?? null, manual: ov.day !== undefined, note: k.note || '' };
}

// ---------- 四象限 ----------
// 横轴「多快要做」：今天/明天内（含已过期）= 短期；纵轴「不做会怎样」：上级/家长/成绩 = 重要。
//   q1 今天必须（短期·重要） q2 重要，这几天内（长期·重要） q3 顺手做掉（短期·一般） q4 慢慢来（长期·一般）
export const QUADS = [
  { id: 'q1', name: '今天必须', tone: 'red' },
  { id: 'q2', name: '重要，这几天内', tone: 'orange' },
  { id: 'q3', name: '顺手做掉', tone: 'yellow' },
  { id: 'q4', name: '慢慢来', tone: 'green' },
];
export function quadrantOf(it, now = new Date()) {
  const due = it.due ? new Date(it.due) : null;
  // 补考：没排日期的提前 2 天进「今天必须」；排了日期的（sched）到那天才进
  const horizon = it.kind === 'makeup' ? (it.sched ? +endOfDay(now) : +now + 2 * DAY) : +endOfDay(new Date(+now + DAY));
  const short = (due && +due <= horizon) || (!due && it.level === 'red');
  const important = it.weight === 'high' || it.level === 'red' || it.level === 'orange' || it.kind === 'makeup';
  return important ? (short ? 'q1' : 'q2') : (short ? 'q3' : 'q4');
}
// 同一格里：过期/最早截止的在前，没日期的在后
export function sortItems(list) {
  return [...list].sort((a, b) => (a.due ? +new Date(a.due) : Infinity) - (b.due ? +new Date(b.due) : Infinity) || String(a.title).localeCompare(String(b.title)));
}
export function dueLabel(due, now = new Date()) {
  if (!due) return '';
  const d = new Date(due);
  const diff = Math.round((+startOfDay(d) - +startOfDay(now)) / DAY);
  const hasTime = d.getHours() !== 23 || d.getMinutes() !== 59;
  const hm = hasTime ? ` ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
  if (+d < +now) return diff === 0 ? `已过${hm}` : `过期 ${-diff} 天`;
  if (diff === 0) return '今天' + hm;
  if (diff === 1) return '明天' + hm;
  if (diff === 2) return '后天' + hm;
  if (diff < 7) return `周${WD[d.getDay()]}${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()}${hm}`;
}

// ---------- 随手加待办：认日期 + 「重要」 ----------
const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
const NUM = s => /^\d+$/.test(s) ? +s : ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 })[s];
export function parseTask(text, now = new Date()) {
  let t = String(text || '').trim();
  let weight = 'normal';
  if (/^[!！]|重要|紧急/.test(t)) { weight = 'high'; t = t.replace(/^[!！]\s*/, '').replace(/^(重要|紧急)[\s，,:：]*/, ''); }
  let date = null, hour = null, min = 0;
  let m;
  if ((m = t.match(/(今天|今晚|明天|明早|后天)/))) date = new Date(+startOfDay(now) + ({ 今天: 0, 今晚: 0, 明天: 1, 明早: 1, 后天: 2 })[m[1]] * DAY);
  else if ((m = t.match(/(下下|下)?(?:周|星期|礼拜)([一二三四五六日天])/))) {
    // 中文的「周」从周一开始：先找本周一，再加偏移；「周五」已过就当下周五
    const mon = new Date(+startOfDay(now) - ((now.getDay() + 6) % 7) * DAY);
    const off = (CN[m[2]] + 6) % 7;
    date = new Date(+mon + (off + (m[1] === '下' ? 7 : m[1] === '下下' ? 14 : 0)) * DAY);
    if (!m[1] && +date < +startOfDay(now)) date = new Date(+date + 7 * DAY);
    date = startOfDay(new Date(+date + 3600000));   // 抵消夏令时（菲律宾没有，保险）
  } else if ((m = t.match(/(\d{1,2})\s*[\/月.]\s*(\d{1,2})\s*[日号]?/))) {
    date = new Date(now.getFullYear(), +m[1] - 1, +m[2]);
    if (+date < +startOfDay(now) - 60 * DAY) date.setFullYear(now.getFullYear() + 1);
  } else if ((m = t.match(/(\d{1,2})\s*[号日]/))) {
    date = new Date(now.getFullYear(), now.getMonth(), +m[1]);
    if (+date < +startOfDay(now)) date.setMonth(date.getMonth() + 1);
  }
  if ((m = t.match(/(\d{1,2})[:：](\d{2})/))) { hour = +m[1]; min = +m[2]; }
  else if ((m = t.match(/(上午|早上|中午|下午|晚上)?\s*([一二三四五六七八九十]{1,2}|\d{1,2})\s*点(半)?/))) {
    hour = NUM(m[2]); min = m[3] ? 30 : 0;
    if ((m[1] === '下午' || m[1] === '晚上') && hour < 12) hour += 12;
    if (!m[1] && hour >= 1 && hour <= 6) hour += 12;      // 「3点」默认下午
  }
  if (hour != null && !date) date = startOfDay(now);
  let due = null;
  if (date) due = hour != null ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, min) : endOfDay(date);
  return { title: t, weight, due };
}

// ---------- 补考 ----------
// 规则（Lynn 2026-12-02 定）：只看当前学季；某考核项全班已录 ≥60% 才算「考过了」（录分进行中的不算缺考）；
// 学生按自己的轨道（std / xce）只追本轨道要考的项；F 不算补考（有成绩就不算）；
// 免追：makeup_exempt.students（整季不追，如分去别班的、转学的）+ makeup_exempt.items（「学号|考核项」单项不补）。
// 登分截止（makeup.deadline）一过，整个补考清单不再显示。
export function computeMakeups({ classes, students, exams, settings, term, exempt = {}, deadline = null, now = new Date() }) {
  if (deadline && +endOfDay(new Date(deadline + 'T00:00:00')) < +now) return [];
  const cfgs = settings.gb_config || {};
  const tracks = settings.gb_track || {};
  const exStu = new Set(exempt.students || []);
  const exItem = new Set(exempt.items || []);
  const has = e => e && (e.raw != null && e.raw !== '' || e.score != null || e.grade);
  const cell = {};
  exams.forEach(e => { if (e.term === term) cell[`${e.student_id}|${e.name}`] = e; });
  const out = [];
  for (const c of classes) {
    const cfg = cfgs[`${c.id}|${term}`];
    if (!cfg || !cfg.items || !cfg.items.length) continue;
    const roster = students.filter(s => s.class_id === c.id && s.active !== false);
    const reqGroups = s => {
      const tk = cfg.tracks && cfg.tracks.xce && tracks[s.id] === 'xce' ? 'xce' : 'std';
      const tr = (cfg.tracks || {})[tk] || Object.values(cfg.tracks || {})[0];
      return tr ? new Set(groupIds(tr)) : null;
    };
    for (const it of cfg.items) {
      const eligible = roster.filter(s => !exStu.has(s.id) && (() => { const g = reqGroups(s); return !g || g.has(it.group); })());
      if (!eligible.length) continue;
      const done = eligible.filter(s => has(cell[`${s.id}|${it.name}`]));
      if (done.length / eligible.length < 0.6) continue;           // 还在录分中
      const miss = eligible.filter(s => !has(cell[`${s.id}|${it.name}`]) && !exItem.has(`${s.id}|${it.name}`));
      if (!miss.length) continue;
      out.push({
        kind: 'makeup', id: `mk:${c.id}:${it.id}`, classId: c.id, className: c.name, item: it,
        title: `${c.name} · ${it.name}`, students: miss.sort((a, b) => (a.num ?? 999) - (b.num ?? 999)),
        due: deadline ? endOfDay(new Date(deadline + 'T00:00:00')) : null, weight: 'high',
      });
    }
  }
  return out;
}

// 补考排了日期的人（desk_state.makeup_sched["学号|考核项"] = {date:'YYYY-MM-DD', time:'HH:MM'|null, note, cal_id}）
// 单独成一条、挂在那天；没排的照旧按「班 · 考核项」一组。录了分就不在补考清单里了，安排自然不再显示。
export function splitScheduled(makeups, sched = {}) {
  const out = [];
  for (const m of makeups) {
    const rest = [];
    for (const s of m.students) {
      const x = sched[`${s.id}|${m.item.name}`];
      const dm = x && /^(\d{4})-(\d{2})-(\d{2})$/.exec(x.date || '');
      if (!dm) { rest.push(s); continue; }
      const tm = /^(\d{1,2}):(\d{2})$/.exec(x.time || '');
      const due = tm ? new Date(+dm[1], +dm[2] - 1, +dm[3], +tm[1], +tm[2]) : endOfDay(new Date(+dm[1], +dm[2] - 1, +dm[3]));
      out.push({ ...m, id: `${m.id}:${s.id}`, students: [s], sched: x, due, title: `补考 · ${s.name} · ${m.className} ${m.item.name}` });
    }
    if (rest.length) out.push({ ...m, students: rest });
  }
  return out;
}

// 邮件里约好、但补考清单里看不到的补考（成绩簿还没建这一项 / 还没录到六成 / 这人被设成整季不追）：
// 以邮件为准（Lynn 12/15 定），按排期单独显示；录了分、或点「补完了」就消失。shown = 补考清单里已经有的「学号|考核项」
export function extraScheduled({ sched = {}, shown = new Set(), students = [], classes = [], exams = [], settings = {}, term }) {
  const cfgs = settings.gb_config || {};
  const has = e => e && (e.raw != null && e.raw !== '' || e.score != null || e.grade);
  const groups = [];
  for (const [key, x] of Object.entries(sched)) {
    if (shown.has(key) || !x || !x.date) continue;
    const i = key.indexOf('|'); if (i <= 0) continue;
    const sid = key.slice(0, i), name = key.slice(i + 1);
    const s = students.find(t => t.id === sid && t.active !== false); if (!s || !name) continue;
    if (has(exams.find(e => e.student_id === sid && e.term === term && e.name === name))) continue;
    const c = classes.find(k => k.id === s.class_id) || {};
    const cfg = cfgs[`${s.class_id}|${term}`];
    const item = ((cfg && cfg.items) || []).find(it => it.name === name) || { id: 'x', name, mode: null, max: null, missing: true };
    groups.push({ kind: 'makeup', id: `mkx:${c.id || s.class_id}:${name}`, classId: s.class_id, className: c.name || '', item, students: [s], due: null, weight: 'high', extra: true });
  }
  return splitScheduled(groups, sched);
}

// 第一次用时算出「整季不追」的人：收起的原班里，不去 XCE、也不在现在任何一个在用的班里的学生（按英文名对）。
// 只算一次存起来，之后以存的为准（12/18 后班级还原也不会变）。
export function initialExempt({ classes, students, settings }) {
  const tucked = new Set(settings.tucked_classes || []);
  const tracks = settings.gb_track || {};
  const norm = s => String(s || '').toUpperCase().replace(/[^A-Z]/g, '');
  const liveNames = new Set(students.filter(s => !tucked.has(s.class_id) && s.active !== false).map(s => norm(s.eng_name)));
  return students
    .filter(s => tucked.has(s.class_id) && s.active !== false && tracks[s.id] !== 'xce' && !liveNames.has(norm(s.eng_name)))
    .map(s => s.id);
}

// 补考录分：和成绩簿录分格同一套等级换算
export function makeupCell(item, sid, term, text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const n = Number(t);
  const grade = autoLetter(item, t);
  if (!grade) return null;
  return { student_id: sid, term, name: item.name, raw: t, score: Number.isFinite(n) ? n : null, grade, override: false };
}

// ---------- 健康度：邮件多久没更新 ----------
export function staleness(lastRunAt, now = new Date()) {
  if (!lastRunAt) return { stale: true, text: '邮件还没同步过' };
  const h = (+now - +new Date(lastRunAt)) / 3600000;
  const wd = now.getDay(), hr = now.getHours();
  const school = wd >= 1 && wd <= 5 && hr >= 8 && hr < 18;
  if (school && h > 2) return { stale: true, text: `邮件 ${Math.floor(h)} 小时未更新` };
  if (h > 26) return { stale: true, text: `邮件 ${Math.floor(h / 24)} 天未更新` };
  const d = new Date(lastRunAt);
  return { stale: false, text: `邮件 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 更新` };
}
