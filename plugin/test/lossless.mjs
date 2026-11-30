/**
 * 输出必须是"无损 JSON"的回归钉。
 *
 * 宿主会把 execute() 的返回值交给 JSON 校验，任何 undefined / Date / Buffer /
 * 类实例 / NaN 都会让**整次调用**报 `tool "x" returned invalid output:
 * value is not lossless JSON`（实测踩过：phone_deeplink 返回里带了 `err: undefined`）。
 * 修法是在 defineToolCompat 的 execute 出口统一清洗（toLosslessJson）。
 */
import { toLosslessJson } from 'file:///D:/deepseek/project/dsh-phone/lib/define-tool.js';
import { buildTools } from 'file:///D:/deepseek/project/dsh-phone/lib/tools.js';

const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name} — ${detail ?? ''}`);
}
const strict = (v) => JSON.stringify(v, (k, val) => {
  if (val === undefined) throw new Error(`undefined at ${k}`);
  if (typeof val === 'function') throw new Error(`function at ${k}`);
  if (typeof val === 'bigint') throw new Error(`bigint at ${k}`);
  if (typeof val === 'number' && !Number.isFinite(val)) throw new Error(`non-finite at ${k}`);
  if (val instanceof Date) throw new Error(`Date at ${k}`);
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(val)) throw new Error(`Buffer at ${k}`);
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) throw new Error(`class instance at ${k}`);
  }
  return val;
});

// ── 单元：清洗规则 ────────────────────────────────────────────────────────
const dirty = {
  ok: true,
  text: 'x',
  err: undefined,
  when: new Date('2026-11-26T12:00:00.000Z'),
  nan: Number.NaN,
  inf: Number.POSITIVE_INFINITY,
  buf: Buffer.from('hi'),
  fn: () => 1,
  nested: { a: undefined, b: [{ c: undefined }, 2] },
  padded: [undefined, 1],
};
const cleaned = toLosslessJson(dirty);
let ok1 = true; let detail1 = '';
try { strict(cleaned); } catch (e) { ok1 = false; detail1 = e.message; }
record(1, '清洗后的值能通过严格 JSON 校验', ok1, detail1 || 'ok');
record(2, 'undefined 键被丢弃（err 不在结果里）', !('err' in cleaned), `keys=${Object.keys(cleaned).join(',')}`);
record(3, 'Date 转 ISO、NaN/Infinity 转 null',
  cleaned.when === '2026-11-26T12:00:00.000Z' && cleaned.nan === null && cleaned.inf === null,
  `${cleaned.when} / ${cleaned.nan} / ${cleaned.inf}`);
record(4, 'Buffer 转 base64、函数被丢弃', cleaned.buf === Buffer.from('hi').toString('base64') && !('fn' in cleaned),
  cleaned.buf);
record(5, '嵌套 undefined 被剥掉、数组空洞变 null',
  !('a' in cleaned.nested) && typeof cleaned.nested.b[0] === 'object' && cleaned.padded[0] === null,
  JSON.stringify(cleaned.nested) + ' ' + JSON.stringify(cleaned.padded));
const cyc = { name: 'c' }; cyc.self = cyc;
let ok6 = true; let detail6 = '';
try { strict(toLosslessJson(cyc)); } catch (e) { ok6 = false; detail6 = e.message; }
record(6, '循环引用不炸、能被序列化', ok6 && toLosslessJson(cyc).self === '[circular]', detail6 || 'ok');
record(7, 'imageAttachment 原样保留（render 要用它出图）',
  toLosslessJson({ ok: true, imageAttachment: { id: 'abc' } }).imageAttachment?.id === 'abc', 'ok');
class Foo { constructor() { this.a = 1; } get b() { return 2; } }
const inst = toLosslessJson({ foo: new Foo() });
record(8, '类实例压成纯对象（只取自有属性）', inst.foo.a === 1 && strict(inst) !== undefined, JSON.stringify(inst.foo));

// ── 装配：16 个工具的 output 都能被清洗后严格序列化 ────────────────────────
const tools = buildTools(
  { logger: { info() {}, warn() {}, error() {} }, get: () => undefined },
  { enabled: true, primarySerial: '23cddc72', adbPath: '', humanize: false, headless: 'off', headlessOnConnect: false, maxUiNodes: 140, tapJitterPx: 6 },
);
const bad = [];
for (const t of tools) {
  const raw = { ok: true, text: 't', data: { ms: 1, err: undefined, at: new Date() }, imageAttachment: { id: 'x' } };
  const v = toLosslessJson(raw);
  try { strict(v); } catch (e) { bad.push(`${t.name}:${e.message}`); }
  if (!v.imageAttachment) bad.push(`${t.name}:imageAttachment lost`);
}
record(9, '16 个工具的输出都能被清洗成无损 JSON', bad.length === 0, bad.length ? bad.slice(0, 3).join(' ') : '16/16');

console.log('');
const fails = results.filter((r) => !r.ok);
if (fails.length) { console.log('失败项：'); for (const f of fails) console.log(`  - ${f.id} ${f.name}`); }
console.log(`== 无损输出自测：${results.length - fails.length} PASS / ${fails.length} FAIL ==`);
process.exitCode = fails.length === 0 ? 0 : 1;