/**
 * settle.mjs — C 项「动作后等稳定再截图」的行为自测（需要真机）。
 *
 * 判据：
 *   - 静止页上 settle 能在预算内判定 settled=true，且帧数 ≥2；
 *   - 预算被压到极小（200ms）时必须诚实返回 settled=false + note，而不是假装稳定；
 *   - expectTextOnScreen({settle:true}) 能把 settle 结果带回来（调用方能判断"图可能还在动"）。
 *
 * 运行：node test/settle.mjs [--skip-device]
 */

import { findAdb, resolveSerial } from '../lib/adb.js';
import * as D from '../lib/device.js';

const results = [];
function record(id, name, ok, detail) {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? `  → ${detail}` : ''}`);
  results.push({ id, name, ok });
}

const skip = process.argv.includes('--skip-device');

if (skip) {
  record(1, '真机：静止页判定 settled（跳过）', true, '--skip-device');
  record(2, '真机：极小预算必须诚实报"没稳定"（跳过）', true, '--skip-device');
  record(3, '真机：expectTextOnScreen 回传 settle（跳过）', true, '--skip-device');
} else {
  const adb = findAdb();
  const { serial } = await resolveSerial(adb, undefined, {});
  const st = await D.deviceState(adb, serial);
  console.log(`设备 ${serial}  ${st.size}  rotation ${st.rotation ?? 0}  前台 ${st.topActivity}\n`);

  const a = await D.settleScreen(adb, serial, { maxMs: 2400, quietMs: 120 });
  record(1, '静止页：给足预算应判定 settled', a.ok && a.settled === true && a.frames >= 2,
    `settled=${a.settled} frames=${a.frames} delta=${a.delta} ${a.ms}ms deltas=[${(a.deltas ?? []).join(',')}]`);

  const b = await D.settleScreen(adb, serial, { maxMs: 200, quietMs: 120 });
  record(2, '预算 200ms：必须报"没稳定"且带 note', b.ok && b.settled === false && Boolean(b.note),
    `settled=${b.settled} frames=${b.frames} note=${b.note ? '有' : '无'}`);

  const e = await D.expectTextOnScreen(adb, serial, '絕對不會出現的字串', { settle: true });
  record(3, 'expectTextOnScreen 回传 settle 元信息',
    Boolean(e.settle) && typeof e.settle.settled === 'boolean',
    `settle=${e.settle ? `settled=${e.settle.settled} ${e.settle.ms}ms` : '缺失'}  found=${e.found} stage=${e.stage}`);
}

const fail = results.filter((r) => !r.ok);
const summary = `${results.length - fail.length}/${results.length} PASS`;
if (fail.length) {
  console.log(`\n${summary} — 失败：${fail.map((f) => f.id).join(', ')}`);
  process.exit(1);
}
console.log(`\n${summary} — C 项（等稳定再截图）行为符合预期`);