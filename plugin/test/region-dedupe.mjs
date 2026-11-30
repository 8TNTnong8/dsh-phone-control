/**
 * region-dedupe.mjs — 验证"同名文字用 region 限定"能把命中拉回正确的行。
 */
import { findAdb, resolveSerial } from '../lib/adb.js';
import * as D from '../lib/device.js';

const adb = findAdb();
const { serial } = await resolveSerial(adb, undefined, {});
const f = await D.frameInfo(adb, serial);
console.log('帧', f.frame);

// 全屏找 0B：多处，取最上面那处
const full = await D.findText(adb, serial, { text: '0B', tap: false, fuzzy: true });
console.log(`全屏 0B → (${full.x},${full.y}) 命中 ${full.matchCount} 行 ambiguous=${full.ambiguous}`);

// 限定到"月流量"那一行右侧
const region = { x: 480, y: 940, w: 560, h: 90 };
const narrowed = await D.findText(adb, serial, { text: '0B', tap: false, fuzzy: true, region });
console.log(`region ${JSON.stringify(region)} → (${narrowed.x},${narrowed.y}) 命中 ${narrowed.matchCount} 行`);
const ok = narrowed.ok && narrowed.y >= region.y && narrowed.y <= region.y + region.h;
console.log(ok ? '✓ region 把命中限定在指定行' : '✗ region 没起作用');
process.exit(ok ? 0 : 1);