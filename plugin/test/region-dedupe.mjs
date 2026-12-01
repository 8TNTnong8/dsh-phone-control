/**
 * region-dedupe.mjs — 验证"同名文字用 region 限定"能把命中拉回正确的行。
 *
 * 这条依赖具体画面（设置 → 数据使用 → "0B"），所以只有在该画面时才做断言；
 * 不在该画面时打印 SKIP 并以 0 退出——**不要把它做成"只要换屏就红的测试"**。
 * 纯逻辑的 region 换算由 test/region-sheet.mjs 覆盖，这条只管真机收益。
 */
import { findAdb, resolveSerial } from '../lib/adb.js';
import * as D from '../lib/device.js';

const adb = findAdb();
const { serial } = await resolveSerial(adb, undefined, {});
const f = await D.frameInfo(adb, serial);
console.log('帧', f.frame);

const full = await D.findText(adb, serial, { text: '0B', tap: false, fuzzy: true }).catch((e) => ({ ok: false, err: String(e.message ?? e) }));
if (!full.ok || (full.matchCount ?? 0) < 2) {
  console.log(`SKIP：当前屏幕没有"多处 0B"（命中 ${full.matchCount ?? 0}）——这条测试需要在"设置→数据使用"页才有效`);
  process.exit(0);
}
console.log(`全屏 0B → (${full.x},${full.y}) 命中 ${full.matchCount} 行 ambiguous=${full.ambiguous}`);

// 限定到"月流量"那一行右侧
const region = { x: 480, y: 940, w: 560, h: 90 };
const narrowed = await D.findText(adb, serial, { text: '0B', tap: false, fuzzy: true, region }).catch((e) => ({ ok: false, err: String(e.message ?? e) }));
if (!narrowed.ok) {
  console.log(`SKIP：该 region 里没有「0B」（${narrowed.err ?? ''}）——画面已不是当初那一页`);
  process.exit(0);
}
console.log(`region ${JSON.stringify(region)} → (${narrowed.x},${narrowed.y}) 命中 ${narrowed.matchCount} 行`);
const ok = narrowed.ok && narrowed.y >= region.y && narrowed.y <= region.y + region.h;
console.log(ok ? '✓ region 把命中限定在指定行' : '✗ region 没起作用');
process.exit(ok ? 0 : 1);