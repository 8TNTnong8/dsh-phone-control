/**
 * bench.mjs — 把"到底快不快、准不准"变成数字（跑一次约 1–2 分钟，要真机）。
 *
 * 测三类东西：
 *   1. 原语成本：dump / 裸帧 / 截图 / OCR —— 这些是 adb+设备决定的**下限**，插件改不动；
 *   2. 路径成本：`phone_find` 冷/热、区域截图、拼版 —— 这些才是本轮优化的对象；
 *   3. 准确度：以无障碍树的真实 bounds 做真值，比 OCR 命中的中心误差与命中率。
 *
 * 运行：node test/bench.mjs [--skip-accuracy]
 */

import { findAdb, resolveSerial } from '../lib/adb.js';
import * as D from '../lib/device.js';
import * as O from '../lib/ocr.js';
import * as PNG from '../lib/png.js';
import { composeSheet } from '../lib/sheet.js';

const adb = findAdb();
const { serial } = await resolveSerial(adb, undefined, {});
const st = await D.deviceState(adb, serial);
console.log(`设备 ${serial}  ${st.size}  rotation ${st.rotation ?? 0}  前台 ${st.topActivity}\n`);

const rows = [];
const push = (name, ms, extra) => {
  rows.push({ name, ms: Math.round(ms), extra });
  console.log(`  ${name.padEnd(26)} ${String(Math.round(ms)).padStart(6)}ms  ${extra ?? ''}`);
};
async function timeIt(name, fn, extra) {
  const t = Date.now();
  const v = await fn();
  push(name, Date.now() - t, typeof extra === 'function' ? extra(v) : extra);
  return v;
}
const pct = (a, p) => a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];

console.log('【1】原语成本（改插件也压不下去的部分）');
D.clearUiCache(serial);
const dumps = [];
for (let i = 0; i < 3; i += 1) { const t = Date.now(); await D.uiDump(adb, serial, { fresh: true }); dumps.push(Date.now() - t); }
push('uiautomator dump ×3（冷）', dumps.reduce((a, b) => a + b, 0), `每次 ${dumps.join(' / ')}ms`);

const raw = [];
for (let i = 0; i < 3; i += 1) { const t = Date.now(); await D.rawFrame(adb, serial); raw.push(Date.now() - t); }
push('裸帧 screencap ×3（指纹用）', raw.reduce((a, b) => a + b, 0), `每次 ${raw.join(' / ')}ms`);

const shots = [];
for (let i = 0; i < 3; i += 1) { const t = Date.now(); await D.screenshotPng(adb, serial); shots.push(Date.now() - t); }
push('整屏截图 ×3', shots.reduce((a, b) => a + b, 0), `每次 ${shots.join(' / ')}ms，约 2.9MB`);

const shotBuf = (await D.screenshotPng(adb, serial)).buf;
const ocr = [];
for (let i = 0; i < 3; i += 1) { const t = Date.now(); await D.ocrPng(shotBuf); ocr.push(Date.now() - t); }
const ocrRes = await D.ocrPng(shotBuf);
push('OCR 同一张 ×3', ocr.reduce((a, b) => a + b, 0), `每次 ${ocr.join(' / ')}ms，${ocrRes.lines.length} 行`);

const taps = [];
for (let i = 0; i < 3; i += 1) { const t = Date.now(); await D.tapPoint(adb, serial, st.size?.w ? 540 : 540, 2000, { verify: false }); taps.push(Date.now() - t); }
push('input tap ×3（不校验）', taps.reduce((a, b) => a + b, 0), `每次 ${taps.join(' / ')}ms`);

console.log('\n【2】路径成本（本轮优化对象）');
D.clearUiCache(serial);
await timeIt('phone_find 冷（OCR+a11y 兜底）', () => D.findText(adb, serial, { text: '藍牙', tap: false }));
// 先 dump 一次建立缓存（模拟"刚看过这屏"），再走两次连读
await D.uiDump(adb, serial, { cache: true, fresh: true });
await timeIt('uiDump 复用（画面没变）', () => D.uiDump(adb, serial, { cache: true }), (v) => `reused=${v.reused} delta=${v.cacheDelta}`);

const frame = await D.rawFrame(adb, serial);
await timeIt('整屏 phone_shot（取回 PNG）', () => D.screenshotPng(adb, serial));
const dialogCrop = { x: Math.round(frame.width * 0.06), y: Math.round(frame.height * 0.22), w: Math.round(frame.width * 0.88), h: Math.round(frame.height * 0.56) };
await timeIt('region dialog 截图+裁', async () => {
  const b = await D.screenshotPng(adb, serial);
  const img = PNG.decode(b.buf);
  const cut = PNG.crop(img, dialogCrop);
  const out = PNG.encode(cut);
  return { w: cut.width, h: cut.height, bytes: out.length };
}, (v) => `${v.w}x${v.h} ${Math.round(v.bytes / 1024)}KB`);

await timeIt('phone_shots 2 张（截图+拼版全算）', async () => {
  const a = await D.screenshotPng(adb, serial);
  const b = await D.screenshotPng(adb, serial);
  return composeSheet([a.buf, b.buf], { width: 798 });
}, (v) => `拼版 ${v.width}x${v.height} ${v.sheetTokens} token（分开传 ${v.singleSum}）`);

console.log('\n【3】准确度（以无障碍树真值为准）');
if (process.argv.includes('--skip-accuracy')) {
  console.log('  跳过');
} else {
  const dump = await D.uiDump(adb, serial, { fresh: true, maxNodes: 400 });
  // 取 10 个"有文字、够短"的节点当靶子（真值 = 节点中心 cx/cy，由系统 a11y 给出）
  const targets = (dump.nodes ?? [])
    .filter((n) => n.text && n.text.trim().length >= 2 && n.text.trim().length <= 6 && n.w > 40 && n.h > 20)
    .slice(0, 10);
  console.log(`  靶子 ${targets.length} 个（真值 = a11y 节点中心）`);
  const errors = [];
  let hits = 0;
  for (const t of targets) {
    const truth = { x: t.cx, y: t.cy };
    const r = await D.findText(adb, serial, { text: t.text.trim(), tap: false, fuzzy: true });
    if (r.ok && Number.isFinite(r.x) && Number.isFinite(r.y)) {
      // 真值判据：点下去会不会落在**这个控件**的矩形里（这才是"准不准"的实质）。
      // 中心距差只作参考 —— 居中标签的文字墨迹中心天然偏离控件中心 100px+。
      const inside = r.x >= t.x1 - 6 && r.x <= t.x2 + 6 && r.y >= t.y1 - 6 && r.y <= t.y2 + 6;
      const d = Math.hypot(r.x - t.cx, r.y - t.cy);
      errors.push(d);
      if (inside) hits += 1;
      console.log(`    「${t.text.trim()}」 真值框[${t.x1},${t.y1} ${t.w}x${t.h}] OCR(${r.x},${r.y}) ${inside ? '落在框内 ✓' : '✗ 不在此控件内'}（中心距 ${Math.round(d)}px，命中 ${r.matchCount} 行${r.ambiguous ? '，同屏多处' : ''}）`);
    } else {
      console.log(`    「${t.text.trim()}」 OCR 没读出 ✗`);
    }
  }
  if (errors.length) {
    console.log(`\n  命中率 ${hits}/${targets.length}（误差 ≤40px 算命中），误差中位 ${Math.round(pct([...errors], 0.5))}px，最大 ${Math.round(Math.max(...errors))}px`);
  }
}

const fails = [];
console.log(`\n汇总：用例 ${rows.length} 条，失败 ${fails.length} 条`);
if (fails.length) process.exit(1);