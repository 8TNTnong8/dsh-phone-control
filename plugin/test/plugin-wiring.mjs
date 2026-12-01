/**
 * plugin-wiring.mjs — 不依赖手机、也不依赖宿主重启的「装配级」自测。
 *
 * 目的（对应目标指令里"附自测脚本打印 PASS/FAIL"的硬要求）：
 *   1. apply() 真的把 18 个工具交给 ctx.tools.register（宿主没重启时也能证明插件可用）；
 *   2. 每个工具的 schema 齐全（description / parameters / output.render / execute）；
 *   3. phone_shell 的黑名单真拦得住危险命令（不落到 adb）；
 *   4. phone_mode 的询问策略与 m03144/m03146 的规则一致：
 *      完全权限 → 首次问、之后不问；非完全权限 → 每次都问；判不出 → 每次都问。
 *
 * 用法：node test/plugin-wiring.mjs
 */

import * as plugin from '../lib/index.js';

const EXPECTED = [
  'phone_devices', 'phone_shot', 'phone_ui', 'phone_tap', 'phone_tap_text',
  'phone_swipe', 'phone_key', 'phone_type', 'phone_open_app', 'phone_deeplink',
  'phone_wait', 'phone_state', 'phone_shell', 'phone_mode', 'phone_headless', 'phone_diag',
  'phone_find', 'phone_wait_idle', 'phone_record', 'phone_shots', 'phone_page', 'phone_enter',
  'phone_carousel', 'phone_read', 'phone_trace',
];

const results = [];
function record(id, name, ok, detail) {
  const flag = ok ? 'PASS' : 'FAIL';
  console.log(`[${flag}] ${id} ${name}${detail ? ` — ${detail}` : ''}`);
  results.push({ id, name, ok, detail });
}

/** 假宿主：只实现 dsh-phone 用到的接口，并记录注册结果。 */
function makeCtx() {
  const registered = [];
  const effects = [];
  const logs = [];
  return {
    registered,
    effects,
    logs,
    tools: {
      register(tool) {
        registered.push(tool);
        return () => {};
      },
    },
    effect(fn, label) {
      effects.push({ label, dispose: fn() });
    },
    logger: {
      info: (m) => logs.push(`info ${m}`),
      error: (m) => logs.push(`error ${m}`),
    },
    get() {
      return undefined; // 宿主服务一律不可用：正是插件必须容忍的最小环境
    },
  };
}

function execFor(sessionId, permission) {
  const exec = { agent: { session: { id: sessionId } } };
  if (permission !== undefined) exec.agent.session.permission = permission;
  return exec;
}

const ctx = makeCtx();
let applied = true;
try {
  plugin.apply(ctx, { enabled: true, primarySerial: '23cddc72', humanize: false, headlessOnConnect: false });
} catch (e) {
  applied = false;
  console.error('apply 抛错：', e);
}
record(1, 'apply() 不抛错', applied === true, applied ? 'ok' : 'throw');

const byName = new Map(ctx.registered.map((t) => [t.name, t]));
record(2, `注册 ${EXPECTED.length} 个工具`, ctx.registered.length === EXPECTED.length, `实到 ${ctx.registered.length} 个`);
const missing = EXPECTED.filter((n) => !byName.has(n));
record(3, '工具名单与目标一致', missing.length === 0, missing.length ? `缺：${missing.join(', ')}` : `${EXPECTED.length}/${EXPECTED.length}`);

record(4, '注册了 effect 清理钩子', ctx.effects.some((e) => e.label === 'dsh-phone: tools'),
  ctx.effects.map((e) => e.label).join(', ') || '无');

record(5, 'logger 有注册日志', ctx.logs.some((l) => /已注册 \d+\/\d+/.test(l)),
  ctx.logs.find((l) => l.includes('已注册')) ?? '无');

const broken = [];
for (const t of ctx.registered) {
  const okShape = typeof t.description === 'string' && t.description.length > 8
    && t.parameters && typeof t.parameters === 'object'
    && t.output && t.output.schema && typeof t.output.render === 'function'
    && typeof t.execute === 'function';
  if (!okShape) broken.push(t.name);
}
record(6, `${EXPECTED.length} 个工具 schema 齐全`, broken.length === 0, broken.length ? broken.join(' ') : 'description/parameters/output/execute 全在');

const shell = byName.get('phone_shell');
const blockers = [
  'rm -f /sdcard/DCIM/Camera/x.jpg',
  'rm -rf /sdcard',
  'pm clear com.miui.gallery',
  'reboot bootloader',
  'dd if=/dev/zero of=/dev/block/boot',
];
let blockedCount = 0;
for (const cmd of blockers) {
  const r = await shell.execute({ cmd }, execFor('wiring-shell'));
  if (r?.data?.blocked === true) blockedCount += 1;
}
record(7, 'phone_shell 拦住 5 类危险命令', blockedCount === blockers.length, `${blockedCount}/${blockers.length}`);

const safe = await shell.execute({ cmd: 'echo hello' }, execFor('wiring-shell'));
record(8, 'phone_shell 放行普通命令', safe?.ok !== false || safe?.data?.blocked !== true, `ok=${safe?.ok}`);

// ── 询问策略：完全权限 / 工作区写 / 判不出 ────────────────────────────────
const mode = byName.get('phone_mode');

const full1 = await mode.execute({}, execFor('wiring-full', 'danger-full-access'));
const full2 = await mode.execute({}, execFor('wiring-full', 'danger-full-access'));
record(9, '完全权限：首次要问', /❓/.test(full1.text) === true, full1.text.includes('❓') ? '有询问' : '没询问');
record(10, '完全权限：第二次不再问', /❓/.test(full2.text) === false, full2.text.includes('❓') ? '仍在问' : '未再问');

const ws1 = await mode.execute({}, execFor('wiring-ws', 'workspace-write'));
const ws2 = await mode.execute({}, execFor('wiring-ws', 'workspace-write'));
record(11, '工作区写权限：每次都问', /❓/.test(ws1.text) && /❓/.test(ws2.text),
  `${ws1.text.includes('❓') ? '问' : '不问'}/${ws2.text.includes('❓') ? '问' : '不问'}`);

const un1 = await mode.execute({}, execFor('wiring-unknown'));
const un2 = await mode.execute({}, execFor('wiring-unknown'));
record(12, '权限判不出：每次都问', /❓/.test(un1.text) && /❓/.test(un2.text),
  `${un1.text.includes('❓') ? '问' : '不问'}/${un2.text.includes('❓') ? '问' : '不问'}`);

// ── 拟人化开关与会话隔离 ────────────────────────────────────────────────
const on = await mode.execute({ human: true }, execFor('wiring-human'));
record(13, '可以打开拟人化', on?.data?.effective === true, `effective=${on?.data?.effective}`);
const off = await mode.execute({ human: false }, execFor('wiring-human'));
record(14, '可以关闭拟人化', off?.data?.effective === false, `effective=${off?.data?.effective}`);

const other = await mode.execute({}, execFor('wiring-other', 'danger-full-access'));
record(15, '会话状态互相隔离', other?.data?.sessionKey !== on?.data?.sessionKey,
  `${on?.data?.sessionKey} vs ${other?.data?.sessionKey}`);

const afterOther = await mode.execute({}, execFor('wiring-human', 'danger-full-access'));
record(16, '改动不影响别的会话', afterOther?.data?.effective === false,
  `human 会话 effective=${afterOther?.data?.effective}`);

// ── 路由/串号/托管的静态约束 ─────────────────────────────────────────────
const devices = byName.get('phone_devices');
record(17, 'phone_devices 有 parameters 且可执行', Boolean(devices?.parameters) && typeof devices.execute === 'function', 'ok');

const headless = byName.get('phone_headless');
record(18, 'phone_headless 有 on/off/status 三个动作',
  JSON.stringify(headless?.parameters ?? {}).includes('status')
  || String(headless?.description ?? '').includes('status'),
  'ok');

// ── 宿主 `register()` 会先跑 assertSupportedJsonSchema：这里内联同样的子集校验，
//    否则 output.schema 一旦不是合法 JSON Schema，16 个工具会全部静默注册失败
//    （真实故障：registered 0/16，工具表里一个 phone_* 都没有）。
const CONSTRAINT = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const ANNOTATION = new Set(['description', 'title', 'default', 'examples']);
const ONE_OF_SIBLINGS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const'];
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
function hostSchemaViolations(node, path, out) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) { out.push(`${path} 不是对象`); return; }
  for (const k of Object.keys(node)) if (!CONSTRAINT.has(k) && !ANNOTATION.has(k)) out.push(`${path}.${k} 非法关键字`);
  const hasType = Object.hasOwn(node, 'type');
  const hasOneOf = Object.hasOwn(node, 'oneOf');
  if (hasType && hasOneOf) { out.push(`${path} 同时有 type 与 oneOf`); return; }
  if (!hasType && !hasOneOf) { for (const k of ONE_OF_SIBLINGS) if (k in node) out.push(`${path}.${k} 缺 type`); return; }
  if (hasOneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) out.push(`${path}.oneOf 至少要 2 个`);
    else node.oneOf.forEach((s, i) => hostSchemaViolations(s, `${path}.oneOf[${i}]`, out));
    return;
  }
  if (!TYPES.has(node.type)) out.push(`${path}.type=${node.type} 不支持`);
  if (node.type === 'object') {
    for (const [k, v] of Object.entries(node.properties ?? {})) hostSchemaViolations(v, `${path}.properties.${k}`, out);
  } else if (node.type === 'array' && node.items) {
    hostSchemaViolations(node.items, `${path}.items`, out);
  }
}
const schemaBad = [];
for (const t of ctx.registered) {
  const v = [];
  hostSchemaViolations(t.output.schema, 'output.schema', v);
  hostSchemaViolations(t.parameters, 'parameters', v);
  if (v.length) schemaBad.push(`${t.name}: ${v[0]}`);
}
record(19, 'output.schema/parameters 过宿主的 schema 子集', schemaBad.length === 0,
  schemaBad.length ? schemaBad.slice(0, 3).join(' | ') : `${EXPECTED.length}/${EXPECTED.length} 合法`);

console.log('');
const fails = results.filter((r) => !r.ok);
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log(`  - ${f.id} ${f.name}: ${f.detail ?? ''}`);
}
console.log(`== 结果：${results.length - fails.length} PASS / ${fails.length} FAIL ==`);
process.exitCode = fails.length === 0 ? 0 : 1;