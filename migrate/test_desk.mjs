// node migrate/test_desk.mjs —— 桌面灵动岛计算层的测试
import * as L from '../site/desklogic.js';
let fail = 0;
const eq = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) fail++; console.log(ok ? '✓' : '✗', name, ok ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); };
const now = new Date(2026, 11, 2, 10, 0); // 周三 12/2 10:00
const P = s => { const r = L.parseTask(s, now); return [r.weight, r.due && L.ymd(r.due), r.due && r.due.getHours() + ':' + r.due.getMinutes()]; };
eq('周五前交成绩', P('周五前交成绩'), ['normal', '2026-12-04', '23:59']);
eq('下周一', P('下周一开会'), ['normal', '2026-12-07', '23:59']);
eq('周一(已过→下周)', P('周一交表'), ['normal', '2026-12-07', '23:59']);
eq('下周三', P('下周三'), ['normal', '2026-12-09', '23:59']);
eq('周日', P('周日备课'), ['normal', '2026-12-06', '23:59']);
eq('明天下午3点', P('明天下午3点 找家长'), ['normal', '2026-12-03', '15:0']);
eq('3点默认下午', P('3点 开会'), ['normal', '2026-12-02', '15:0']);
eq('12/15', P('12/15 交评语'), ['normal', '2026-12-15', '23:59']);
eq('12月20日', P('12月20日前 登分'), ['normal', '2026-12-20', '23:59']);
eq('!重要 无日期', P('！联系家长'), ['high', null, null]);
eq('5号→下月', P('1号 交'), ['normal', '2027-01-01', '23:59']);
eq('14:30', P('今天14:30 系会'), ['normal', '2026-12-02', '14:30']);

const Q = it => L.quadrantOf(it, now);
eq('red 无日期 → q1', Q({ level: 'red' }), 'q1');
eq('orange 后天 → q2', Q({ level: 'orange', due: new Date(2026, 11, 4, 12) }), 'q2');
eq('orange 明天 → q1', Q({ level: 'orange', due: new Date(2026, 11, 3, 12) }), 'q1');
eq('普通 今天 → q3', Q({ weight: 'normal', due: new Date(2026, 11, 2, 18) }), 'q3');
eq('普通 无日期 → q4', Q({ weight: 'normal' }), 'q4');
eq('过期普通 → q3', Q({ due: new Date(2026, 10, 30) }), 'q3');
eq('补考 截止还远 → q2', Q({ kind: 'makeup', due: new Date(2026, 11, 20) }), 'q2');
eq('补考 截止 2 天内 → q1', Q({ kind: 'makeup', due: new Date(2026, 11, 3, 23, 59) }), 'q1');
eq('dueLabel 明天', L.dueLabel(new Date(2026, 11, 3, 23, 59, 59), now), '明天');
eq('dueLabel 过期', L.dueLabel(new Date(2026, 10, 30, 23, 59, 59), now), '过期 2 天');
eq('dueLabel 后天 15:00', L.dueLabel(new Date(2026, 11, 4, 15, 0), now), '后天 15:00');
eq('dueLabel 周一', L.dueLabel(new Date(2026, 11, 7, 9, 0), now), '周一 09:00');

// 补考
const items = [{ id: 'i1', name: '听写1', group: 'g1', mode: 'raw', max: 50 }, { id: 'i2', name: '写作', group: 'g2', mode: 'raw', max: 20 }, { id: 'i3', name: '听写2', group: 'g1', mode: 'raw', max: 50 }];
const cfg = { items, tracks: { std: { cats: [{ id: 'c', groups: [{ id: 'g1' }, { id: 'g2' }] }] }, xce: { cats: [{ id: 'c', groups: [{ id: 'g1' }] }] } } };
const students = [1, 2, 3, 4, 5].map(n => ({ id: 'A_' + n, class_id: 'A', num: n, name: 'S' + n, eng_name: 'N' + n, active: true }));
const exams = [];
for (const n of [1, 2, 3, 4]) exams.push({ student_id: 'A_' + n, term: 'Q2', name: '听写1', raw: '40' });
for (const n of [1, 2, 3]) exams.push({ student_id: 'A_' + n, term: 'Q2', name: '写作', raw: '15' });
exams.push({ student_id: 'A_1', term: 'Q2', name: '听写2', raw: '30' });   // 只有 1/5 录了 → 录分中
exams.push({ student_id: 'A_5', term: 'Q1', name: '写作', raw: '15' });    // 别的学季，不算
const settings = { gb_config: { 'A|Q2': cfg }, gb_track: { A_4: 'xce' } };
const mk = L.computeMakeups({ classes: [{ id: 'A', name: '10A' }], students, exams, settings, term: 'Q2', now });
eq('补考：听写1 缺 5 号', mk.filter(x => x.item.name === '听写1').map(x => x.students.map(s => s.id)), [['A_5']]);
eq('补考：写作 缺 5（4 号 xce 不考写作）', mk.filter(x => x.item.name === '写作').map(x => x.students.map(s => s.id)), [['A_5']]);
eq('补考：听写2 录分中不算', mk.filter(x => x.item.name === '听写2').length, 0);
const mk2 = L.computeMakeups({ classes: [{ id: 'A', name: '10A' }], students, exams, settings, term: 'Q2', now, exempt: { students: ['A_5'] } });
eq('免追整季', mk2.length, 0);
const mk3 = L.computeMakeups({ classes: [{ id: 'A', name: '10A' }], students, exams, settings, term: 'Q2', now, exempt: { items: ['A_5|写作'] } });
eq('单项不补', mk3.map(x => x.item.name), ['听写1']);
eq('截止已过不显示', L.computeMakeups({ classes: [{ id: 'A', name: '10A' }], students, exams, settings, term: 'Q2', now, deadline: '2026-12-01' }).length, 0);
eq('截止当天还显示', L.computeMakeups({ classes: [{ id: 'A', name: '10A' }], students, exams, settings, term: 'Q2', now, deadline: '2026-12-02' }).length, 2);

// 排了日期的补考单独成一条
{
  const sp = L.splitScheduled(mk, { 'A_5|听写1': { date: '2026-12-04', time: '12:10', note: '午休' }, 'A_5|写作': { date: '2026-12-02' }, 'A_4|听写1': { date: 'bad' } });
  const one = sp.find(x => x.sched && x.item.name === '听写1');
  eq('split: 单人一条', one && [one.students.map(s => s.id), L.ymd(one.due), one.due.getHours(), one.id], [['A_5'], '2026-12-04', 12, mk.find(x => x.item.name === '听写1').id + ':A_5']);
  eq('split: 其余仍成组', sp.filter(x => !x.sched).map(x => [x.item.name, x.students.map(s => s.id)]), mk.map(x => [x.item.name, x.students.map(s => s.id).filter(id => id !== 'A_5')]).filter(x => x[1].length));
  eq('split: 后天的排期在 q2', Q(one), 'q2');
  eq('split: 当天无时间 → q1、23:59', [Q(sp.find(x => x.sched && x.item.name === '写作')), sp.find(x => x.sched && x.item.name === '写作').due.getHours()], ['q1', 23]);
  eq('split: 没排的补考 2 天内仍进 q1', Q({ kind: 'makeup', weight: 'high', due: new Date(2026, 11, 4, 9, 0) }), 'q1');
  eq('split: 无安排原样', L.splitScheduled(mk, {}).length, mk.length);
}

{ // 邮件约了、成绩簿里还没有的补考（以邮件为准）
  const st = [{ id: 'J_1', class_id: 'J', name: '杜金荣', active: true }, { id: 'J_2', class_id: 'J', name: '乙', active: true }];
  const base = { students: st, classes: [{ id: 'J', name: '9E' }], term: 'Q2', settings: { gb_config: { 'J|Q2': { items: [{ id: 'a', name: '口语', mode: 'letter' }] } } } };
  const sched = { 'J_1|MT': { date: '2026-12-16', note: '午休' }, 'J_2|口语': { date: '2026-12-17' }, 'J_1|口语': { date: '2026-12-18' }, 'Z_9|MT': { date: '2026-12-16' } };
  const ex = L.extraScheduled({ ...base, sched, shown: new Set(['J_1|口语']), exams: [] });
  eq('extra: 只出清单外的、认得的人', ex.map(x => x.title).sort(), ['补考 · 乙 · 9E 口语', '补考 · 杜金荣 · 9E MT']);
  eq('extra: 成绩簿没有这项 → missing', ex.find(x => x.item.name === 'MT').item.missing, true);
  eq('extra: 成绩簿有这项 → 正常录分', !!ex.find(x => x.item.name === '口语').item.missing, false);
  eq('extra: 录了分就不再出', L.extraScheduled({ ...base, sched, shown: new Set(['J_1|口语']), exams: [{ student_id: 'J_1', term: 'Q2', name: 'MT', raw: '80' }] }).length, 1);
}

eq('initialExempt', L.initialExempt({
  classes: [], settings: { tucked_classes: ['O'], gb_track: { O_1: 'xce' } },
  students: [{ id: 'O_1', class_id: 'O', eng_name: 'AA' }, { id: 'O_2', class_id: 'O', eng_name: 'Bb, C' }, { id: 'O_3', class_id: 'O', eng_name: 'DD' }, { id: 'X_1', class_id: 'X', eng_name: 'BB C' }],
}), ['O_3']);
eq('makeupCell 42/50', L.makeupCell(items[0], 'A_5', 'Q2', '42'), { student_id: 'A_5', term: 'Q2', name: '听写1', raw: '42', score: 42, grade: 'B+', override: false });
eq('makeupCell 坏输入', L.makeupCell(items[0], 'A_5', 'Q2', 'xx'), null);
eq('dayOf 覆盖', L.dayOf('2026-12-02', { days: { '2026-12-02': { day: null, note: 'x' } } }, { '2026-12-02': { day: 5 } }), { day: 5, manual: true, note: 'x' });
eq('classesOn D5', L.classesOn('2026-12-02', 5).map(c => c.title + c.start.getHours()), ['10H8', '10B12', '9E13']);
eq('staleness 3h', L.staleness(new Date(2026, 11, 2, 7, 0), now).text, '邮件 3 小时未更新');
eq('staleness ok', L.staleness(new Date(2026, 11, 2, 9, 5), now), { stale: false, text: '邮件 09:05 更新' });
console.log(fail ? `\n${fail} 项失败` : '\n全部通过'); process.exit(fail ? 1 : 0);
