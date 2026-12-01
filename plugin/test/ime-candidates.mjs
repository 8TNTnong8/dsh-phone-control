// 候选条无障碍解析的离线单测：不碰真机，喂人造节点。
// 为什么要单测：候选行是"输入法随机渲染的一簇 TextView"，形状只在这台机验证过一次，
// 解析规则一旦被后人改宽/改窄，最容易悄悄失效（找得到但不准 / 找不到但不报错）。
import * as D from '../lib/device.js';

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); } else { fail += 1; console.log(`FAIL ${name} ${extra}`); }
}

// 真机抓下来的候选行（搜狗 24 键）：14 个节点，宽 121/100 交替，clickable=false
const nodes = [
  { text: '真', x1: 18, y1: 1507, w: 121, h: 60, clickable: false },
  { text: '西安', x1: 142, y1: 1507, w: 100, h: 60, clickable: false },
  { text: '搜索', x1: 245, y1: 1507, w: 100, h: 60, clickable: false },
  { text: '你好吗', x1: 348, y1: 1507, w: 121, h: 60, clickable: false },
  { text: '這裡有很長一行建議文字而且不該進候選', x1: 0, y1: 1403, w: 900, h: 52, clickable: false },
  { text: '搜尋發現', x1: 0, y1: 1175, w: 288, h: 96, clickable: false },
  { text: '1', x1: 900, y1: 1507, w: 30, h: 60, clickable: false },
];

const cands = D.imeCandidatesFromNodes(nodes, { frameW: 1080, frameH: 2400 });
ok('只留候选行（4 个汉字候选）', cands.length === 4, JSON.stringify(cands.map((c) => c.text)));
ok('按 x 从左到右', cands.map((c) => c.text).join(',') === '真,西安,搜索,你好吗', cands.map((c) => c.text).join(','));
ok('中心坐标 = 框中心', cands[1].cx === 192 && cands[1].cy === 1537, JSON.stringify(cands[1]));
ok('长建议行被高度规则挡掉', !cands.some((c) => /很長一行/.test(c.text)));
ok('纯数字节点被挡掉（不是汉字）', !cands.some((c) => c.text === '1'));

// 搜索建议行（真机抓的：两三个词隔得很远）→ 不能当成候选条
const suggestions = [
  { text: '未转变者中国南方', x1: 55, y1: 1508, w: 304, h: 52, clickable: false },
  { text: '星布谷地', x1: 571, y1: 1508, w: 152, h: 52, clickable: false },
];
ok('搜索建议行不被当候选条（数量少 + 间隙大）', D.imeCandidatesFromNodes(suggestions, { frameW: 1080, frameH: 2400 }).length === 0);

// 挑词：整条 > 前缀 > 包含
const p1 = D.pickCandidateNode(cands, '搜索');
ok('整条相等命中「搜索」', p1.ok && p1.candidate === '搜索', JSON.stringify(p1));
const p2 = D.pickCandidateNode(cands, '你');
ok('包含命中「你好吗」', p2.ok && p2.candidate === '你好吗', JSON.stringify(p2));
const p3 = D.pickCandidateNode(cands, '不存在');
ok('没有时 ok=false 且回候选表', p3.ok === false && p3.candidates.length === 4);

// 空树 / 空目标
ok('空树不炸', D.imeCandidatesFromNodes([], {}).length === 0);
ok('空目标不命中', D.pickCandidateNode(cands, '').ok === false);

console.log(`\n${pass} PASS ${fail} FAIL`);
process.exit(fail ? 1 : 0);