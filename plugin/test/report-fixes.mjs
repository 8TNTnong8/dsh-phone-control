#!/usr/bin/env node
/**
 * 针对"2026-12-01 第二轮复测报告"里剩下的三条，做纯离线断言：
 *
 *   1) 空白判据：这台机上**纯黑页也不是 mean≈0**（实测 mean 13.7 / std 19.9），
 *      旧口径 mean≤8 && std≤6 永不触发 → 改按"亮像素占比"判。
 *   2) 选项必须左对齐成列：BA 任務面板的假选项一个 x1313、一个 x1755（差 442px），
 *      不能被当成 A/B/C 选项返回。
 *   3) 进度读数：4 位分母（142/2405）一定是两段数字被缝在一起，要丢掉。
 *
 * 用法：node test/report-fixes.mjs
 */
import * as D from '../lib/device.js';

let pass = 0;
let fail = 0;
function ck(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`ok   ${name}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}

// ── 1. 空白判据 ──────────────────────────────────────────────────────────────
// 真黑页实测值（复测报告原文）：mean 13.7 / std 19.9，亮像素占比极低
ck('真黑页（mean13.7 std19.9 bright0.002）算空白', D.isBlankLuma({ mean: 13.7, std: 19.9, bright: 0.002 }) === true);
ck('about:blank（mean28.3 std16.9 bright0.004）算空白', D.isBlankLuma({ mean: 28.3, std: 16.9, bright: 0.004 }) === true);
// 正常页面（复测报告里的 bottom 区实测 mean 156 / std 57）不能算空白
ck('正常页面（mean156 std57 bright0.42）不算空白', D.isBlankLuma({ mean: 156, std: 57, bright: 0.42 }) === false);
// 暗色主题页面：整体暗但亮像素还不少（文字/按钮）→ 不算空白
ck('暗色页（mean 22 bright 0.09）不算空白', D.isBlankLuma({ mean: 22, std: 40, bright: 0.09 }) === false);
// 老调用方只给 mean/std（没有 bright）时退回 std 判据
ck('无 bright 时退回 std 判据', D.isBlankLuma({ mean: 5, std: 3 }) === true && D.isBlankLuma({ mean: 5, std: 30 }) === false);

// lumaOfRaw 现在要顺带给出 bright 占比
const W = 64; const H = 64;
function fakeRaw(fill) {
  const data = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H; i += 1) { data[i * 4] = fill; data[i * 4 + 1] = fill; data[i * 4 + 2] = fill; data[i * 4 + 3] = 255; }
  return { ok: true, width: W, height: H, data };
}
const black = D.lumaOfRaw(fakeRaw(12));
const white = D.lumaOfRaw(fakeRaw(240));
ck('lumaOfRaw 给出 bright（黑=0）', black && black.bright === 0, JSON.stringify(black));
ck('lumaOfRaw 给出 bright（白=1）', white && white.bright === 1, JSON.stringify(white));
ck('lumaOfRaw 黑页被判空白', D.isBlankLuma(black) === true);
ck('lumaOfRaw 白页不被判空白', D.isBlankLuma(white) === false);

// ── 2. 选项必须左对齐（BA 假选项的例子）─────────────────────────────────────
const baPanel = [
  { text: 'A) rea 30 第 30 任務 Coming Soon.. 學園與青春的故事', x: 1313, y: 364, w: 300, h: 30, cy: 379 },
  { text: 'C)lear: -', x: 1755, y: 924, w: 60, h: 24, cy: 936 },
];
const r1 = D.parseChoiceBlock(baPanel, { frameH: 1080 });
ck('未对齐的"圆标行"不当选项返回', r1.options.length === 0, JSON.stringify(r1.options));
ck('未对齐时给 lowConfidence', r1.lowConfidence === true);
ck('未对齐时保留 suspectedOptions 供排查', Array.isArray(r1.suspectedOptions) && r1.suspectedOptions.length === 2);

// 真选择题：A–D 左对齐成列 → 正常拆出 4 个
const quiz = ['A. 直布羅陀', 'B. 蘇伊士運河', 'C. 巴拿馬運河', 'D. 馬六甲海峽'].map((t, i) => ({
  text: t, x: 120, y: 400 + i * 90, w: 500, h: 40, cy: 420 + i * 90,
}));
const r2 = D.parseChoiceBlock(quiz, { frameH: 2400 });
ck('对齐的 A–D 拆出 4 个选项', r2.options.length === 4, JSON.stringify(r2.options.map((o) => o.key)));
ck('对齐时不算 lowConfidence', r2.lowConfidence !== true);

// 只有一个"圆标行" → 不算选项（上轮大厅的 C) CCC）
const one = [{ text: 'C) CCC', x: 1889, y: 858, w: 80, h: 26, cy: 871 }];
const r3 = D.parseChoiceBlock(one, { frameH: 2400 });
ck('单个圆标行不出选项', r3.options.length === 0 && r3.lowConfidence === true);

// ── 3. 进度读数 ─────────────────────────────────────────────────────────────
// 142/240 + 金币 445,370,226 被正则缝成 142/2405 → 必须丢掉
const pg1 = D.parseChoiceBlock([{ text: 'AP 142/2405', x: 10, y: 10, w: 200, h: 30, cy: 25 }], { frameH: 2400 });
ck('4 位分母的进度被丢弃', pg1.progress === null, JSON.stringify(pg1.progress));
// 正常进度 2/8 要保留
const pg2 = D.parseChoiceBlock([{ text: '完成每日任務 2/8', x: 10, y: 10, w: 300, h: 30, cy: 25 }], { frameH: 2400 });
ck('正常进度 2/8 保留', pg2.progress && pg2.progress.num === 2 && pg2.progress.den === 8, JSON.stringify(pg2.progress));
// 分母比分子大太多（1/240 可以，1/2405 不行）
ck('1/240 保留', (() => { const p = D.parseChoiceBlock([{ text: '次數 1/240', x: 0, y: 0, w: 100, h: 20, cy: 10 }], {}).progress; return p && p.den === 240; })());

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);