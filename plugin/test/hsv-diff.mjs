/**
 * hsv-diff.mjs — 指纹差异度量的单测（B 计划：把 RGB 平均差换成 HSV 感知度量）。
 *
 * 判据：
 *   - 相同画面 = 0；
 *   - 高饱和的色相变化要显著（红↔绿）；
 *   - 灰色↔灰色、明暗微调要很小（否则"息屏/环境光/时钟秒数"都会让 wait_idle 抖）；
 *   - 对称；rgb 模式保留旧行为。
 */

import { rgbToHsv, sigDistance } from '../lib/device.js';

const results = [];
function record(id, name, ok, detail) {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? `  → ${detail}` : ''}`);
  results.push({ id, name, ok });
}

const sigOf = (pixels) => ({ ok: true, sig: pixels.flat(), width: 1, height: pixels.length, step: 1 });
const dist = (p1, p2, opts) => sigDistance(sigOf(p1), sigOf(p2), opts);

record(1, 'HSV：纯红 → 纯绿 色相 120°',
  Math.abs(Math.abs(rgbToHsv(255, 0, 0).h - rgbToHsv(0, 255, 0).h) - 1 / 3) < 1e-6,
  `${rgbToHsv(255, 0, 0).h.toFixed(3)} → ${rgbToHsv(0, 255, 0).h.toFixed(3)}`);
record(2, 'HSV：灰色 s=0', rgbToHsv(128, 128, 128).s === 0, String(rgbToHsv(128, 128, 128).s));

record(3, '相同画面 = 0', dist([[10, 200, 90]], [[10, 200, 90]]) === 0, '0');
record(4, '对称', Math.abs(dist([[255, 0, 0]], [[0, 0, 255]]) - dist([[0, 0, 255]], [[255, 0, 0]])) < 1e-9, 'ok');

const hue = dist([[255, 0, 0]], [[0, 255, 0]]);
record(5, '高饱和色相变化显著（红↔绿 ≥ 40）', hue >= 40, hue.toFixed(1));

const gray = dist([[128, 128, 128]], [[136, 136, 136]]);
record(6, '灰↔灰几乎不算变化（< 2，远小于色相的 93）', gray < 2, gray.toFixed(2));

const dark = dist([[64, 64, 64]], [[128, 128, 128]]);
record(7, '明暗变化温和（< 25）', dark < 25, dark.toFixed(1));

const rgbHue = dist([[255, 0, 0]], [[0, 255, 0]], { mode: 'rgb' });
record(8, 'rgb 模式保留旧语义（红↔绿 = 170）', Math.abs(rgbHue - 170) < 1e-6, rgbHue.toFixed(1));

record(9, '不可比时返回 null', sigDistance({ ok: true, sig: [1, 2, 3] }, { ok: true, sig: [1, 2, 3, 4] }) === null, 'null');
record(10, '一方失败时返回 null', sigDistance({ ok: false }, { ok: true, sig: [1] }) === null, 'null');

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS${failed.length ? `  失败：${failed.map((r) => r.id).join(',')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;