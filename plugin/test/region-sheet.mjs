/**
 * region-sheet.mjs — 区域裁剪（B 项）+ 新工具注册面（A 项入口）单测。
 *
 * 判据：
 *   - 预设按**比例**换算，竖屏/横屏都成立（写死像素迟早错一个轴）；
 *   - 不认识的区域名要报错并给出可选值（不静默返回全屏）；
 *   - 显式 {x,y,w,h} 直接接受，非法尺寸要拒绝；
 *   - 工具总数与 plugin-wiring.mjs 的 EXPECTED 一致，`phone_shots` 存在且参数齐全，`phone_shot` 新增了 region。
 *
 * 运行：node test/region-sheet.mjs
 */

import fs from 'node:fs';
import { REGION_PRESETS, resolveRegion, buildTools } from '../lib/tools.js';

const results = [];
function record(id, name, ok, detail) {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? `  → ${detail}` : ''}`);
  results.push({ id, name, ok });
}

// ── 预设 ───────────────────────────────────────────────────────────────────
record(1, '预设名齐全（dialog/bottom/top/center）',
  ['dialog', 'bottom', 'top', 'center'].every((k) => REGION_PRESETS[k]),
  Object.keys(REGION_PRESETS).join(','));

const dlg = resolveRegion('1080x2400', 'dialog');
record(2, '竖屏 dialog 按比例换算',
  dlg.ok && dlg.crop.w === Math.round(1080 * 0.88) && dlg.crop.h === Math.round(2400 * 0.56),
  dlg.ok ? `[${dlg.crop.x},${dlg.crop.y} ${dlg.crop.w}x${dlg.crop.h}]` : dlg.err);

const bot = resolveRegion('2400x1080', 'bottom');
record(3, '横屏 bottom 贴底',
  bot.ok && bot.crop.x === 0 && bot.crop.w === 2400 && bot.crop.y + bot.crop.h === 1080,
  bot.ok ? `[${bot.crop.x},${bot.crop.y} ${bot.crop.w}x${bot.crop.h}]` : bot.err);

const same = resolveRegion('1080x2400', 'center');
record(4, 'center 居中且不越界',
  same.ok && same.crop.x > 0 && same.crop.y > 0
  && same.crop.x + same.crop.w <= 1080 && same.crop.y + same.crop.h <= 2400,
  same.ok ? `[${same.crop.x},${same.crop.y} ${same.crop.w}x${same.crop.h}]` : same.err);

const bad = resolveRegion('1080x2400', 'dialgo');
record(5, '不认识的区域名 → 报错且列可选值', bad.ok === false && /dialog/.test(bad.err ?? ''), bad.err);

const noSize = resolveRegion(undefined, 'dialog');
record(6, '读不到帧尺寸 → 报错（不猜）', noSize.ok === false && /帧尺寸/.test(noSize.err ?? ''), noSize.err);

const custom = resolveRegion('1080x2400', { x: 10, y: 20, w: 300, h: 400 });
record(7, '显式 {x,y,w,h} 原样接受',
  custom.ok && custom.preset === 'custom' && custom.crop.x === 10 && custom.crop.h === 400,
  JSON.stringify(custom.crop));

const zero = resolveRegion('1080x2400', { x: 0, y: 0, w: 0, h: 100 });
record(8, 'w=0 → 拒绝', zero.ok === false && /w>0/.test(zero.err ?? ''), zero.err);

// ── 工具注册面 ─────────────────────────────────────────────────────────────
const tools = buildTools({ get: () => null }, {});
const names = tools.map((t) => t.name);
const expected = (fs.readFileSync(new URL('./plugin-wiring.mjs', import.meta.url), 'utf8').match(/const EXPECTED = \[([\s\S]*?)\];/) ?? [, ''])[1].split(',').filter((x) => x.includes('phone_')).length;
record(9, `工具总数与 plugin-wiring 的 EXPECTED 一致（${expected}）`, tools.length === expected, `${tools.length}: ${names.length}`);
record(10, 'phone_shots 存在', names.includes('phone_shots'), names.includes('phone_shots') ? 'ok' : '缺失');

const shots = tools.find((t) => t.name === 'phone_shots');
const sp = shots?.parameters?.properties ?? shots?.parameters ?? {};
record(11, 'phone_shots 参数齐全（shots/gapMs/width/region/saveTo）',
  ['shots', 'gapMs', 'width', 'region', 'saveTo'].every((k) => sp[k]),
  Object.keys(sp).join(','));

const shot = tools.find((t) => t.name === 'phone_shot');
const sps = shot?.parameters?.properties ?? shot?.parameters ?? {};
record(12, 'phone_shot 新增 region 参数', Boolean(sps?.region), Boolean(sps?.region) ? 'ok' : '缺失');
record(13, 'phone_shot 的 region 与 crop 并存（crop 优先）',
  Boolean(sps?.crop) && Boolean(sps?.region), 'ok');
record(14, '默认值：shots 默认 2、gapMs 默认 400 写在描述里',
  /默认 2/.test(sp?.shots?.description ?? '') && /默认 400/.test(sp?.gapMs?.description ?? ''),
  `${sp?.shots?.description ?? ''} / ${sp?.gapMs?.description ?? ''}`);

const invalid = shots?.output?.schema;
record(15, 'phone_shots 的输出 schema 合法（宿主只认 type/properties 那套）',
  invalid && typeof invalid === 'object' && invalid.type === 'object' && invalid.properties,
  invalid ? invalid.type : 'missing');

const fail = results.filter((r) => !r.ok);
const summary = `${results.length - fail.length}/${results.length} PASS`;
if (fail.length) {
  console.log(`\n${summary} — 失败：${fail.map((f) => `${f.id} ${f.name}`).join('; ')}`);
  process.exit(1);
}
console.log(`\n${summary} — 区域裁剪 + 新工具注册面通过`);