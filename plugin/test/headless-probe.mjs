// 息屏托管（headless）真机验证：dim 模式能让屏幕"看起来灭"但仍可截图/读屏/滑动，且能原样还原。
//
//   node test/headless-probe.mjs [serial]
//
// 不碰锁屏、不需要 PIN：dim 模式屏幕仍在工作，只是亮度 0。

import * as D from '../lib/device.js';
import { findAdbAsync } from '../lib/adb.js';

const adb = await findAdbAsync();
const serial = process.argv[2] ?? '23cddc72';
const out = [];
const say = (s) => { out.push(s); console.log(s); };

/** 裸帧平均亮度（0–255）：证明"画面还在渲染"，而不是黑屏。 */
async function meanLuma() {
  const f = await D.rawFrame(adb, serial);
  if (!f.ok || !f.data) return null;
  const buf = f.data;
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 3 < buf.length; i += 4 * 97) { // 采样步进，够用且快
    sum += 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
    n += 1;
  }
  return n ? sum / n : null;
}

function fingerprint(nodes) {
  return nodes.slice(0, 60).map((n) => `${n.cls}|${n.desc}|${n.text}`).join(';').length
    + ':' + nodes.length + ':' + nodes.slice(0, 12).map((n) => n.desc || n.text).join('|');
}

const base = await D.readDisplayBaseline(adb, serial);
say(`基线: brightness=${base.brightness} auto=${base.mode} timeout=${base.timeout} stayon=${base.stayon}`);

const before = await D.rawFrame(adb, serial);
const lumaBefore = await meanLuma();
say(`托管前画面: ${before.ok ? `${before.width}x${before.height} 平均亮度 ${lumaBefore?.toFixed(1)}` : '失败 ' + before.err}`);

const on = await D.headlessOn(adb, serial, { mode: 'dim' });
say(`托管开启: ok=${on.ok} mode=${on.mode} 当前亮度=${on.verify?.current?.brightness} awake=${on.verify?.awake} screenOn=${on.verify?.screenOn}`);

await D.sleep(1200);
const lumaAfter = await meanLuma();
say(`托管后画面平均亮度: ${lumaAfter?.toFixed(1)}（应仍 > 0，证明画面继续渲染，只是背光为 0）`);

const ui1 = await D.uiDump(adb, serial);
say(`托管中读屏: ok=${ui1.ok} 节点=${ui1.nodes?.length ?? 0}`);
const fp1 = ui1.ok ? fingerprint(ui1.nodes) : '';
const sw = await D.swipe(adb, serial, { fromX: 540, fromY: 1700, toX: 540, toY: 900, durationMs: 300 });
await D.sleep(600);
const ui2 = await D.uiDump(adb, serial);
const fp2 = ui2.ok ? fingerprint(ui2.nodes) : '';
say(`托管中滑动: ok=${sw.ok} 段数=${sw.segments ?? '?'} 帧指纹${fp1 !== fp2 ? '变化（事件真的送达了）' : '未变（可疑）'}`);

const shot = await D.screenshotPng(adb, serial);
say(`托管中截图: ok=${shot.ok} ${shot.ok ? `${(shot.buf.length / 1024).toFixed(0)}KB ${shot.ms}ms` : shot.err}`);

const off = await D.headlessOff(adb, serial);
say(`还原: ok=${off.ok} brightness=${off.current?.brightness} auto=${off.current?.mode} timeout=${off.current?.timeout} stayon=${off.current?.stayon}`);

const pass = [];
const fail = [];
const check = (id, name, cond, detail) => {
  (cond ? pass : fail).push(`[${cond ? 'PASS' : 'FAIL'}] ${id} ${name} — ${detail}`);
};

check('H1', '开启托管后亮度为 0', String(on.verify?.current?.brightness) === '0', `brightness=${on.verify?.current?.brightness}`);
check('H2', '系统仍然醒着', on.verify?.awake === true, `wakefulness=${on.verify?.awake}`);
check('H3', '屏幕没有被关掉（可截屏可读屏）', before.ok && on.verify?.screenOn !== false && ui1.ok, `screenOn=${on.verify?.screenOn} ui=${ui1.ok}`);
check('H4', '画面仍在渲染（不是黑屏）', (lumaAfter ?? 0) > 0.5, `平均亮度 ${lumaAfter?.toFixed(1)}`);
check('H5', '托管中滑动事件送达', fp1 !== '' && fp1 !== fp2, fp1 !== fp2 ? '帧指纹变化' : '帧指纹未变');
check('H6', '托管中截图可用', shot.ok === true, shot.ok ? `${(shot.buf.length / 1024).toFixed(0)}KB` : String(shot.err));
// 自动亮度开着时 screen_brightness 会自己漂（实测 672↔724），逐字节相等是错的判据。
const nearBaseline = (cur, bas) => {
  const a = Number(cur?.brightness);
  const b = Number(bas?.brightness);
  return Number.isFinite(a) && a > 0 && (!Number.isFinite(b) || Math.abs(a - b) <= 60)
    && String(cur?.mode) === String(bas?.mode)
    && String(cur?.timeout) === String(bas?.timeout);
};
check('H7', '还原到基线（允许自动亮度 ±60 的漂移）', nearBaseline(off.current, base),
  `brightness=${off.current?.brightness}（基线 ${base.brightness}） auto=${off.current?.mode} timeout=${off.current?.timeout}`);

console.log('\n' + [...pass, ...fail].join('\n'));
console.log(`\n== 结果：${pass.length} PASS / ${fail.length} FAIL ==`);
process.exitCode = fail.length === 0 ? 0 : 1;