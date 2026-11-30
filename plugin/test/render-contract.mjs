/**
 * 宿主 render 契约 + 托管幂等性检查（不需要宿主重启，需要手机在线）。
 *
 * 两个真实故障的回归钉：
 *   1) `output.render(args, value)` 是**两个参数**。曾写成 `render(value)`，
 *      宿主把 args 当 value 传进来 → 文本恒为空 → 工具在会话里显示 "(no output)"。
 *   2) 重复 `headlessOn()` 不能把"已经 dim 的状态"记成基线，否则永远还原不回原亮度。
 */
import fs from 'node:fs';
import { buildTools } from 'file:///D:/deepseek/project/dsh-phone/lib/tools.js';
import * as D from 'file:///D:/deepseek/project/dsh-phone/lib/device.js';
import { findAdbAsync } from 'file:///D:/deepseek/project/dsh-phone/lib/adb.js';

const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name} — ${detail ?? ''}`);
}

// ── 1. render 契约（纯计算，不需要设备）──────────────────────────────────
const settings = {
  enabled: true, primarySerial: '23cddc72', adbPath: '', humanize: false,
  headless: 'off', headlessOnConnect: false, maxUiNodes: 140, tapJitterPx: 6,
};
const tools = buildTools({ logger: { info() {}, warn() {}, error() {} }, get: () => undefined }, settings);
const sample = { ok: true, text: '样例文本', data: { a: 1 } };
const bad = [];
for (const t of tools) {
  // 宿主真实调用形态：render(args, value)
  const parts = t.output.render({ serial: 'x' }, sample);
  const text = Array.isArray(parts) ? parts.filter((p) => p.type === 'text').map((p) => p.text).join('') : '';
  if (text !== '样例文本') bad.push(`${t.name}:${JSON.stringify(text).slice(0, 12)}`);
}
record(1, '16 个工具的 render(args, value) 都回文本', bad.length === 0, bad.length ? bad.slice(0, 3).join(' ') : '16/16');
record(2, 'render 带上 imageAttachment 时会产出 image part',
  tools.find((t) => t.name === 'phone_shot').output.render({}, { text: 't', imageAttachment: { id: 'i' } })
    .some((p) => p.type === 'image'), 'ok');

// ── 2. 托管幂等性（需要手机）─────────────────────────────────────────────
const adb = await findAdbAsync('').catch(() => null);
let serial = null;
try {
  const { listDevices, resolveSerial } = await import('file:///D:/deepseek/project/dsh-phone/lib/adb.js');
  const list = await listDevices(adb);
  // resolveSerial 返回的是设备对象（不是裸字符串），取 .serial
  const picked = await resolveSerial(adb, undefined, { primarySerial: '23cddc72' });
  serial = typeof picked === 'string' ? picked : picked?.serial ?? null;
  record(3, '至少一台在线设备', Boolean(serial), `${list.length} 台 / 选中 ${serial}`);
} catch (e) {
  record(3, '至少一台在线设备', false, e.message);
}

if (serial) {
  // 先确保设备不在托管态：宿主可能已经自动 dim 过它，那样读到的"基线"会是 0，
  // 后续断言就会把 672 vs 0 误判成 bug（实测踩过）。
  await D.headlessOff(adb, serial).catch(() => {});
  await D.sleep(300);
  const baselineBefore = await D.readDisplayBaseline(adb, serial);
  record(4, '读到原始显示基线', baselineBefore.ok === true,
    `brightness=${baselineBefore.brightness} auto=${baselineBefore.mode} timeout=${baselineBefore.timeout}`);

  const on1 = await D.headlessOn(adb, serial, { mode: 'dim' });
  record(5, '第一次托管进 dim', on1.ok === true && on1.verify?.dim === true,
    `brightness=0 awake=${on1.verify?.awake}`);
  // 自动亮度开着时读数会漂（实测 672↔680），所以基线只要求"非 0 且与读数接近、模式一致"
  const nearBaseline = (v) => {
    const a = Number(v);
    const b = Number(baselineBefore.brightness);
    return Number.isFinite(a) && a > 0 && Number.isFinite(b) && Math.abs(a - b) <= 60;
  };
  record(6, '第一次托管记下的基线是原始值（自动亮度会漂，容忍 ±60）',
    nearBaseline(on1.saved?.brightness) && String(on1.saved?.autoBrightness) === String(baselineBefore.mode),
    `saved=${on1.saved?.brightness}/auto=${on1.saved?.autoBrightness} 原始=${baselineBefore.brightness}/auto=${baselineBefore.mode}`);

  const on2 = await D.headlessOn(adb, serial, { mode: 'dim' });
  record(7, '重复托管不会把 0 记成基线', nearBaseline(on2.saved?.brightness),
    `saved.brightness=${on2.saved?.brightness}`);

  const off = await D.headlessOff(adb, serial);
  record(8, '还原回到原始亮度',
    Number(off.current?.brightness) > 0 && String(off.current?.mode) === String(baselineBefore.mode),
    `brightness=${off.current?.brightness} auto=${off.current?.mode} timeout=${off.current?.timeout}`);
  record(9, '还原成功且不再处于托管态',
    off.ok === true && off.dim !== true, `ok=${off.ok} dim=${off.dim} brightness=${off.current?.brightness}`);

  // 兜底：如果上面任何一步把亮度写歪了，强制写回原始值
  if (String(off.current?.brightness) !== String(baselineBefore.brightness)) {
    await D.headlessOff(adb, serial).catch(() => {});
  }
}

  // ── 10/11 输入路径的返回形状（phone_type 曾因读 r.sent.length 崩 "Cannot read properties of undefined"）──
  const ascii = await D.typeText(adb, serial, 'abc123');
  record(10, '输入 ASCII 返回 sent/chunks（工具要读 sent.length）',
    typeof ascii.sent === 'string' && ascii.sent === 'abc123' && Number.isFinite(ascii.chunks),
    `sent=${ascii.sent} chunks=${ascii.chunks} ok=${ascii.ok}`);

  const zh = await D.typeText(adb, serial, '你好世界');
  record(11, '输入中文直接拒绝并给 3 条替代',
    zh.ok === false && zh.reason === 'cjk-unsupported' && (zh.alternatives ?? []).length === 3,
    `reason=${zh.reason} alternatives=${(zh.alternatives ?? []).length}`);

console.log('');
const fails = results.filter((r) => !r.ok);
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log(`  - ${f.id} ${f.name}: ${f.detail ?? ''}`);
}
console.log(`== render/托管自测：${results.length - fails.length} PASS / ${fails.length} FAIL ==`);
process.exitCode = fails.length === 0 ? 0 : 1;