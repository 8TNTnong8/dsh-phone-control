#!/usr/bin/env node
/**
 * humanize.mjs — 拟人化模式的纯数学自测（不需要手机、不需要宿主）。
 *
 * 目标指令里对"拟人化"有四条硬要求，这里逐条用统计断言钉住：
 *   1) 动作间隔与页面停留随机化（不是等间隔）
 *   2) 点击落在目标区域内的随机偏移（不是正中，也不出界）
 *   3) 滑动走曲线轨迹且起止变速（多段、非匀速、路径有侧向弯）
 *   4) 避免等间隔重复动作与匀速滑动（同参数多次调用结果不同）
 * 另外钉住"默认关闭"和"可复现（同 seed 同结果）"。
 */

import { rng, randInt, choice, delayMs, offsetInBox, bezier, swipeSegments, typeChunks } from '../lib/human.js';

let pass = 0;
let fail = 0;
const rows = [];

function check(id, name, cond, detail = '') {
  if (cond) {
    pass += 1;
    rows.push(`[PASS] ${id} ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail += 1;
    rows.push(`[FAIL] ${id} ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const BOX = { x1: 100, y1: 800, x2: 500, y2: 1000 };
const cx = Math.round((BOX.x1 + BOX.x2) / 2);
const cy = Math.round((BOX.y1 + BOX.y2) / 2);

// ── 1. 动作间隔：机器为 0，拟人非等间隔且落在界内 ────────────────────────────
check(1, '机器模式不加延时', delayMs(false) === 0);

const nextA = rng(12345);
const delays = Array.from({ length: 300 }, () => delayMs(true, { minMs: 120, maxMs: 450 }, nextA));
const uniqueDelays = new Set(delays).size;
const inBounds = delays.every((d) => d >= 120 && d <= 450 + 900);
const stdev = Math.sqrt(delays.reduce((s, d) => s + (d - delays.reduce((a, b) => a + b, 0) / delays.length) ** 2, 0) / delays.length);
check(2, '拟人延时全落在 [120,1350] 内', inBounds, `min=${Math.min(...delays)} max=${Math.max(...delays)}`);
check(3, '拟人延时不是等间隔', uniqueDelays > 60 && stdev > 30, `不同取值 ${uniqueDelays}/300，标准差 ${stdev.toFixed(1)}ms`);

// ── 2. 点击落点 ───────────────────────────────────────────────────────────────
const nextB = rng(777);
const machinePts = Array.from({ length: 50 }, () => offsetInBox(BOX, false, 6, nextB));
check(4, '机器模式只在中正负 jitter 内', machinePts.every((p) => Math.abs(p.x - cx) <= 6 && Math.abs(p.y - cy) <= 6));

const nextC = rng(2024);
const humanPts = Array.from({ length: 500 }, () => offsetInBox(BOX, true, 6, nextC));
const inside = humanPts.every((p) => p.x >= BOX.x1 && p.x <= BOX.x2 && p.y >= BOX.y1 && p.y <= BOX.y2);
const notCenter = humanPts.filter((p) => p.x !== cx || p.y !== cy).length;
const spanX = Math.max(...humanPts.map((p) => p.x)) - Math.min(...humanPts.map((p) => p.x));
const spanY = Math.max(...humanPts.map((p) => p.y)) - Math.min(...humanPts.map((p) => p.y));
check(5, '拟人落点始终在控件矩形内', inside);
check(6, '拟人落点基本不落在正中', notCenter / humanPts.length > 0.9, `${notCenter}/500 非正中`);
check(7, '拟人落点有足够横向散布', spanX > (BOX.x2 - BOX.x1) * 0.3, `x 跨度 ${spanX}px / 框宽 ${BOX.x2 - BOX.x1}px`);
check(8, '拟人落点有足够纵向散布', spanY > (BOX.y2 - BOX.y1) * 0.3, `y 跨度 ${spanY}px / 框高 ${BOX.y2 - BOX.y1}px`);

// ── 3. 滑动：多段、变速、有侧向弧度 ───────────────────────────────────────────
const nextD = rng(99);
const humanSwipe = swipeSegments(true, { fromX: 540, fromY: 1900, toX: 540, toY: 900, durationMs: 320 }, nextD);
const segs = humanSwipe.segments;
const totalMs = segs.reduce((s, x) => s + x.ms, 0);
const msSet = new Set(segs.map((s) => s.ms));
check(9, '拟人滑动切成 3–5 段', segs.length >= 3 && segs.length <= 5, `${segs.length} 段`);
check(10, '拟人滑动总时长接近目标', Math.abs(totalMs - 320) <= 60, `合计 ${totalMs}ms / 目标 320ms`);
check(11, '拟人滑动各段时长不等（起止变速）', msSet.size >= 2, `取值 ${[...msSet].join(',')}ms`);
check(12, '拟人滑动路径有侧向弯（非直线）', humanSwipe.path.some((p) => Math.abs(p.x - 540) > 5), `最大偏离 ${Math.max(...humanSwipe.path.map((p) => Math.abs(p.x - 540)))}px`);

const machineSwipe = swipeSegments(false, { fromX: 540, fromY: 1900, toX: 540, toY: 900, durationMs: 320 });
check(13, '机器滑动是单段直线', machineSwipe.segments.length === 1
  && machineSwipe.segments[0].x1 === 540 && machineSwipe.segments[0].x2 === 540
  && machineSwipe.segments[0].ms === 320);

// 同一参数连续两次必须不一样（"避免等间隔重复动作"）
const swipeA = swipeSegments(true, { fromX: 540, fromY: 1900, toX: 540, toY: 900, durationMs: 320 }, rng(null));
const swipeB = swipeSegments(true, { fromX: 540, fromY: 1900, toX: 540, toY: 900, durationMs: 320 }, rng(null));
const sameSeg = JSON.stringify(swipeA.segments) === JSON.stringify(swipeB.segments);
check(14, '两次拟人滑动的轨迹不同（不重复）', !sameSeg);

// ── 4. 可复现：同 seed 完全一致 ───────────────────────────────────────────────
const s1 = swipeSegments(true, { fromX: 0, fromY: 0, toX: 100, toY: 400, durationMs: 300 }, rng(42));
const s2 = swipeSegments(true, { fromX: 0, fromY: 0, toX: 100, toY: 400, durationMs: 300 }, rng(42));
check(15, '同 seed 结果可复现', JSON.stringify(s1) === JSON.stringify(s2));

// ── 5. 输入分块 ───────────────────────────────────────────────────────────────
const text = 'minecraft123';
const chunksHuman = typeChunks(text, true, rng(5));
check(16, '拟人输入把文本切块可还原', chunksHuman.join('') === text && chunksHuman.length > 1, `${chunksHuman.length} 块`);
check(17, '机器输入一次灌完', typeChunks(text, false).length === 1 && typeChunks(text, false)[0] === text);

// ── 6. 默认关闭（配置与运行时状态） ──────────────────────────────────────────
const plugin = await import('../lib/index.js');
const cfg = await plugin.Config?.['~standard']?.validate?.({ enabled: true });
check(18, '配置默认 humanize=false', cfg?.value?.humanize === false, `humanize=${cfg?.value?.humanize}`);
const P = await import('../lib/policy.js');
P.resetAll();
// ⚠️ resolveMode(ctx, exec, defaults) 返回对象；会话键取自 exec.agent.session.id（否则退回环境变量），
//    所以测试必须显式造一个 exec，不能直接把裸字符串当 ctx 传进去（那会落到别的会话键上）。
const execT = { agent: { session: { id: 'humanize-test-session' } } };
const modeOff = P.resolveMode({}, execT, { humanize: false });
check(19, '新会话默认非拟人', modeOff.effective === false && P.stateOf('humanize-test-session').human === null,
  `effective=${modeOff.effective} human=${P.stateOf('humanize-test-session').human}`);
P.setHuman('humanize-test-session', true);
const modeOn = P.resolveMode({}, execT, { humanize: false });
check(20, 'phone_mode 可打开拟人', modeOn.effective === true, `effective=${modeOn.effective}`);

// ── 7. 基础随机工具 ───────────────────────────────────────────────────────────
const nextE = rng(11);
const ints = Array.from({ length: 200 }, () => randInt(nextE, 1, 6));
check(21, 'randInt 落在闭区间内', ints.every((v) => v >= 1 && v <= 6) && new Set(ints).size === 6);
const picks = Array.from({ length: 200 }, () => choice(nextE, ['a', 'b', 'c']));
check(22, 'choice 只返回列表内元素', picks.every((v) => ['a', 'b', 'c'].includes(v)) && new Set(picks).size === 3);
const seq = Array.from({ length: 20 }, () => randInt(rng(1), 0, 100));
check(23, 'rng 对同 seed 产生同序列', JSON.stringify(seq) === JSON.stringify(Array.from({ length: 20 }, () => randInt(rng(1), 0, 100))));

console.log(rows.join('\n'));
console.log(`\n== 拟人化自测：${pass} PASS / ${fail} FAIL ==`);
if (fail > 0) {
  console.log('失败项：');
  for (const r of rows.filter((x) => x.startsWith('[FAIL]'))) console.log(`  - ${r.slice(7)}`);
}
process.exitCode = fail === 0 ? 0 : 1;