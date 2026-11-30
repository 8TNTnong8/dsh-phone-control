/**
 * headless-auto.mjs — 验证「插件一接触手机就自动托管成息屏」这条要求。
 *
 *   1. headlessOnConnect: true 时，只调一次**只读**工具 phone_state → 不应该改屏幕；
 *   2. 再调一次**碰屏幕**的工具 phone_ui → 应自动进入 dim 托管（亮度 0、系统醒着）；
 *   3. 插件收尾（restoreAll）应把它原样还原。
 *
 * 用法：node test/headless-auto.mjs [serial]
 */

import { buildTools } from '../lib/tools.js';
import * as D from '../lib/device.js';
import { findAdbAsync } from '../lib/adb.js';

const serial = process.argv[2] ?? '23cddc72';
const ctx = {
  tools: { register: () => () => {} },
  effect: () => {},
  logger: { info: () => {}, error: () => {} },
  get: () => undefined,
};

const adb = await findAdbAsync();
// 先把可能残留的托管还原掉，保证基线读的是真实原始值
try { await D.headlessOff(adb, serial); } catch { /* 没托管过就忽略 */ }
const base = await D.readDisplayBaseline(adb, serial);
console.log(`基线：亮度 ${base.brightness}（自动 ${base.mode}）、休眠 ${base.timeout}ms、插电常亮 ${base.stayon}`);

const tools = buildTools(ctx, {
  enabled: true, primarySerial: serial, adbPath: '', humanize: false,
  headless: 'dim', headlessOnConnect: true, maxUiNodes: 140, tapJitterPx: 6,
});

const byName = (n) => tools.find((t) => t.name === n);
const exec = { agent: { session: { id: 'headless-auto' } } };

const r1 = await byName('phone_state').execute({}, exec);
const afterRead = await D.headlessStatus(adb, serial);
console.log(`只读调用 phone_state：ok=${r1.ok} → 亮度 ${afterRead.current.brightness}（应保持 ${base.brightness}）`);

const r2 = await byName('phone_ui').execute({ serial }, exec);
const mid = await D.headlessStatus(adb, serial);
console.log(`碰屏调用 phone_ui：ok=${r2.ok} → 亮度 ${mid.current.brightness}、系统 ${mid.awake ? '醒着' : '休眠'}、已存基线=${mid.saved ? '有' : '无'}`);

const restored = await tools.restoreAll();
console.log(`收尾还原：${JSON.stringify(restored)}`);
const after = await D.readDisplayBaseline(adb, serial);
console.log(`还原后：亮度 ${after.brightness}（自动 ${after.mode}）、休眠 ${after.timeout}ms、插电常亮 ${after.stayon}`);

const checks = [
  // ⚠️ 自动亮度开着时 screen_brightness 会自己漂（672↔724），所以 A1/A5 不能要求逐字节相等：
  // 只读工具只需保证"没被弄黑"，还原只需保证"回到非 0 且与基线差 ≤60"。
  ['A1', '只读工具不改屏幕（没被弄黑）', String(afterRead.current.brightness) !== '0', `亮度 ${afterRead.current.brightness}（基线 ${base.brightness}）`],
  ['A2', '碰屏幕的工具有调用即自动 dim', String(mid.current.brightness) === '0', `亮度 ${mid.current.brightness}`],
  ['A3', '托管时系统仍醒着', mid.awake === true, `awake=${mid.awake}`],
  ['A4', '设备侧存了基线', Boolean(mid.saved), mid.saved ? JSON.stringify(mid.saved) : '无'],
  ['A5', '收尾还原到基线亮度（±60，自动亮度会漂）', String(after.brightness) !== '0' && Math.abs(Number(after.brightness) - Number(base.brightness)) <= 60, `${after.brightness} vs ${base.brightness}`],
  ['A6', '收尾还原自动亮度', String(after.mode) === String(base.mode), `${after.mode} vs ${base.mode}`],
  ['A7', '收尾还原休眠超时', String(after.timeout) === String(base.timeout), `${after.timeout} vs ${base.timeout}`],
  ['A8', '收尾后设备侧基线已清', String((await D.headlessStatus(adb, serial)).saved) === 'null', 'ok'],
];

let fail = 0;
for (const [id, name, ok, detail] of checks) {
  if (!ok) fail += 1;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name} — ${detail}`);
}
console.log(`\n== 结果：${checks.length - fail} PASS / ${fail} FAIL ==`);
process.exitCode = fail === 0 ? 0 : 1;