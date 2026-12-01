/** 只读探测用：把返回值压成短字符串，绝不抛错。 */
function safe(v) {
  try {
    if (v === undefined) return 'undefined';
    if (v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    return JSON.stringify(v).slice(0, 300);
  } catch {
    return String(v).slice(0, 120);
  }
}
/** topActivity() 返回的是对象（{ok, activity, raw, via, ms}），打印一律走这里。 */
function topName(top) {
  if (!top) return '?';
  if (typeof top === 'string') return top;
  return top.activity || '?';
}

/**
 * tools.js — 19 个工具的定义与实现。
 *
 * 约定：
 *   - 所有动作工具的返回里都带 `human`（本次是否按拟人化执行）与可选的 `ask`（要不要问用户开拟人化）；
 *   - 设备选择永不猜：`serial` > 配置的 primarySerial > 唯一在线设备，否则报错并列出全部；
 *   - 只走 adb：不建窗口、不动鼠标、不碰用户前台。
 */

import { shell, execOut } from './adb.js';
import * as A from './adb.js';
import * as D from './device.js';
import * as PNG from './png.js';
import { defineToolCompat } from './define-tool.js';
import * as P from './policy.js';
import * as ID from './identity.js';
import * as fs from 'node:fs';
import * as TR from './trace.js';
import * as CL from './classify.js';
import * as CS from './consent.js';

const ZERO = { type: 'number' };
const S = { type: 'string' };
const B = { type: 'boolean' };

/**
 * 常用画面区域（比例，基于当前帧尺寸）。
 *
 * 为什么按比例：竖屏 1080×2400 与横屏 2400×1080 是两套坐标，写死像素必然会错一个轴；
 * 比例在两种朝向下都成立。
 *
 * dialog 取"中间偏上"的一大块：弹窗标题+正文+按钮通常都在中段，四周留白没用。
 */
const REGION_PRESETS = {
  dialog: { x: 0.06, y: 0.22, w: 0.88, h: 0.56 },
  bottom: { x: 0, y: 0.72, w: 1, h: 0.28 },
  top: { x: 0, y: 0, w: 1, h: 0.28 },
  center: { x: 0.1, y: 0.3, w: 0.8, h: 0.4 },
};
export { REGION_PRESETS };

/**
 * 把 `region`（预设名或 {x,y,w,h}）解析成裁剪矩形。
 * 预设按帧尺寸换算；显式 {x,y,w,h} 原样接受（仍夹到图内）。
 */
export function resolveRegion(frameSize, region) {
  if (!region) return null;
  // 工具参数是 JSON schema 的 string 时，模型会把 {x,y,w,h} 当 JSON 字符串传进来 —— 这里统一解掉，
  // 免得每个工具各写一遍（实测 phone_carousel 第一次就是这么报"不认识区域 {…}"的）。
  if (typeof region === 'string' && region.trim().startsWith('{')) {
    try {
      region = JSON.parse(region);
    } catch {
      return { ok: false, err: `region 看起来是 JSON 但解析失败：${region.slice(0, 80)}` };
    }
  }
  const parseSize = (s) => {
    const m = /^(\d+)x(\d+)$/.exec(String(s ?? ''));
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  };
  const size = parseSize(frameSize);
  if (typeof region === 'string') {
    const preset = REGION_PRESETS[String(region).toLowerCase()];
    if (!preset) return { ok: false, err: `不认识的区域「${region}」：可选 ${Object.keys(REGION_PRESETS).join(' / ')}，或直接给 {x,y,w,h}` };
    if (!size) return { ok: false, err: `读不到帧尺寸（${frameSize}），无法按比例算区域` };
    return {
      ok: true,
      preset: String(region).toLowerCase(),
      crop: {
        x: Math.round(size.w * preset.x),
        y: Math.round(size.h * preset.y),
        w: Math.round(size.w * preset.w),
        h: Math.round(size.h * preset.h),
      },
    };
  }
  if (typeof region === 'object') {
    const crop = {
      x: Math.round(Number(region.x ?? 0)),
      y: Math.round(Number(region.y ?? 0)),
      w: Math.round(Number(region.w ?? 0)),
      h: Math.round(Number(region.h ?? 0)),
    };
    if (!(crop.w > 0 && crop.h > 0)) return { ok: false, err: 'region 需要 w>0、h>0' };
    return { ok: true, preset: 'custom', crop };
  }
  return { ok: false, err: 'region 只接受预设名或 {x,y,w,h}' };
}

/**
 * 从 PNG 缓冲里抽指纹（RGB 小样），用于判断"这几张图之间到底变没变"。
 * 与 device.frameSig 用的是同一套 sigDistance 口径，因此阈值可复用。
 */
function pngSig(buf, step = 48) {
  try {
    const d = PNG.decode(buf);
    if (!d.ok) return { ok: false, err: d.err };
    const ch = d.channels;
    const stride = d.width * ch;
    const st = Math.max(8, Number(step) || 48);
    const sig = [];
    for (let y = 0; y + st < d.height; y += st) {
      for (let x = 0; x + st < d.width; x += st) {
        const i = y * stride + x * ch;
        sig.push(d.data[i], d.data[i + 1], d.data[i + 2]);
      }
    }
    return { ok: true, sig, width: d.width, height: d.height, step: st };
  } catch (e) {
    return { ok: false, err: String(e?.message ?? e) };
  }
}

/**
 * 宿主的 render 签名是 `render(args, value)` —— **两个参数**（见 dsh-see-now 的 tool-spec）。
 * 曾经写成 `render(value)`，宿主要内容时把 args 当 value 传进来 →
 * `String(undefined)` → 文本恒为空，工具在会话里显示成“(no output)”。
 */
function textRender(args, value) {
  const parts = [];
  if (value?.imageAttachment) parts.push({ type: 'image', attachment: value.imageAttachment });
  parts.push({ type: 'text', text: String(value?.text ?? '') });
  return parts;
}

const output = {
  schema: { ok: { type: 'boolean' }, text: S, data: { type: 'json' } },
  render: textRender,
};

/** 把「要不要问」拼进文本。 */
function withAsk(text, decision) {
  if (!decision?.text) return text;
  return `${text}\n\n${decision.text}`;
}

/**
 * 敏感页闸门（同意，不是技术限制）。
 *
 * FLAG_SECURE 页面 `screencap` 一定是 0 字节，adb 没有旁路；能做的只有"用无障碍树读"，
 * 那等于读用户的密码框/二维码/银行页。所以这里**先问**，不偷偷降级。
 *
 * 规则（客户口径）：完全权限的对话只在第一次问、允许后本对话一直有效；其它权限每次都问。
 * `allowSecure:true` 表示"用户已经同意了这一次"。
 */
function secureGate(serial, exec, args = {}) {
  const perm = P.detectPermission(ctx, exec);
  const scope = P.sessionKey(exec);
  const info = CS.consentNeeded(serial, { perm: perm.level, scope });
  if (args.allowSecure === true) {
    if (info.needed) CS.noteGranted(serial, { perm: perm.level, scope });
    return { allowed: true, info, perm, scope, granted: info.needed };
  }
  CS.noteAsked(serial, { perm: perm.level, scope });
  return { allowed: false, info, perm, scope };
}

/** 敏感页没拿到同意时的统一返回（必须显眼，不能让调用方以为"只是没截到"）。 */
function secureRefusal(serial, gate) {
  const { info, perm } = gate;
  return {
    ok: false,
    text: `${info.ask}\n\n（设备 ${serial}｜权限 ${perm.level ?? '未知'}｜这页截图必为 0 字节，adb 没有旁路——所以只能问。）`,
    data: {
      serial,
      needConsent: true,
      code: CL.FAILURE_CODES.SECURE,
      level: info.level,
      permission: perm.level ?? null,
    },
  };
}

/**
 * 点完之后的断言（`expectText` / `expectGone`）。
 * 转场给两次机会（350ms / 400ms）：立刻断言会读到旧页面（实测）。
 */
async function assertAfter(adb, serial, args = {}) {
  if (!args.expectText && !args.expectGone) return { exp: null, gone: null, blocked: false };
  let exp = null;
  let gone = null;
  for (let i = 0; i < 2; i += 1) {
    await D.sleep(i === 0 ? 350 : 400);
    exp = args.expectText ? await D.expectTextOnScreen(adb, serial, args.expectText) : null;
    gone = args.expectGone ? await D.expectTextGone(adb, serial, args.expectGone) : null;
    if ((exp && exp.ok === false) || (gone && gone.ok === false)) break;
    const okText = !exp || exp.found === true;
    const okGone = !gone || gone.gone === true;
    if (okText && okGone) break;
  }
  const blocked = Boolean((exp && exp.ok === false) || (gone && gone.ok === false));
  return { exp, gone, blocked };
}

/**
 * 点一下 + 断言，断言没过就先"原地复判"再小步平移重试。
 *
 * 为什么需要重试：Unity/画布类界面的模态弹窗会吞掉点击（画面照样有变化、`changed=true`），
 * 实测扫荡确认按"面板中心+偏移"点空两次，白扫一轮。断言（expectText / expectGone）能识别
 * 这种静默失败，而小步平移（±16px）能覆盖"按钮框比估的位置偏一点"的情况。
 *
 * 为什么第一轮失败不立刻平移：界面转场/动画需要时间，原地复判（不重复点）能区分
 * "界面还没画完"和"真的点空了"，避免因为截图时机太早而多点一次（实测设置页返回时
 * 首轮断言必失败，等 400ms 后同一坐标就通过了）。
 */
const TAP_RETRY_OFFSETS = [[0, 0], null, [16, 0], [-16, 0], [0, 14]];
/**
 * 断言失败后再等多久复判一次（默认 200ms）。
 *
 * 为什么是 200 而不是"立刻"：截图+OCR 本身要 0.7–1.5s，界面转场常常刚好卡在
 * 这两次判定之间。实测 200ms 足够让"弹窗真的关了"和"点了没反应"分开——前者
 * 复判就能过，后者复判还是不变（省掉一次白点的 ±16px 平移）。
 * 每个落点最多判 2 次：第 1 次失败 → 等 200ms → 第 2 次；仍失败才平移重试。
 */
const ASSERT_DELAY_MS = 200;
/**
 * 把"等稳定"的结果说成人话（没开 settle 就返回空串）。
 * 特意把"仍在动"也报出来：那时候的断言失败不等于动作失败。
 */
function settleNote(r) {
  const s = r?.attempts?.find((a) => a.settle)?.settle;
  if (!s) return '';
  if (s.err) return `\n稳定：未知（${s.err}）`;
  return s.settled
    ? `\n稳定：已静止再断言（差 ${s.delta}，等了 ${s.ms}ms）`
    : `\n稳定：⚠️ 画面一直在动（差 ${s.delta}，等满 ${s.ms}ms 就继续）——这一轮断言失败不等于动作没生效`;
}
const ASSERT_ATTEMPTS = 2;
async function tapWithAssert(adb, serial, x, y, opts) {
  const assertOn = Boolean(opts.expectText || opts.expectGone);
  const offsets = assertOn ? TAP_RETRY_OFFSETS : [[0, 0]];
  const attempts = [];
  let exp = null;
  let gone = null;
  let lastTap = null;
  for (let i = 0; i < offsets.length; i += 1) {
    const off = offsets[i];
    if (off) {
      lastTap = await D.tapPoint(adb, serial, x + off[0], y + off[1], opts);
      if (!lastTap.ok) return { ok: false, attempts, last: lastTap, verdict: 'no-op', err: lastTap.err, retried: i };
      attempts.push({ x: x + off[0], y: y + off[1], tapped: true, changed: lastTap.changed ?? null, delta: lastTap.delta ?? null });
      if (opts.settle === true) {
        // C 项：等画面稳住再断言（有上限；游戏里等不到也照样继续，只是标出来）
        const st = await D.settleScreen(adb, serial, { maxMs: 1600 });
        attempts[attempts.length - 1].settle = st.ok ? { settled: st.settled, delta: st.delta, ms: st.ms } : { err: st.err };
      } else {
        await D.sleep(ASSERT_DELAY_MS);
      }
    } else {
      // 首轮不重复点，只等界面画完
      await D.sleep(450);
      attempts.push({ tapped: false, note: '等待后原地复判（不重复点）' });
    }
    // 同一落点最多判 ASSERT_ATTEMPTS 次，间隔 ASSERT_DELAY_MS
    for (let k = 0; k < ASSERT_ATTEMPTS; k += 1) {
      exp = opts.expectText ? await D.expectTextOnScreen(adb, serial, opts.expectText) : null;
      gone = opts.expectGone ? await D.expectTextGone(adb, serial, opts.expectGone) : null;
      // 截图/OCR 失败（典型：FLAG_SECURE 页面截出 0 字节）不是"动作没生效"：不重试、不诬告
      if ((exp && exp.ok === false) || (gone && gone.ok === false)) {
        const err = (exp?.err || gone?.err || '截图/OCR 不可用').slice(0, 240);
        return { ok: false, attempts, last: lastTap, exp, gone, verdict: 'capture-blocked', err, retried: Math.max(0, i - 1) };
      }
      const okText = !exp || exp.found === true;
      const okGone = !gone || gone.gone === true;
      attempts[attempts.length - 1].assert = { found: exp ? exp.found : null, gone: gone ? gone.gone : null, try: k + 1 };
      if (okText && okGone) {
        const retried = attempts.filter((a) => a.tapped).length - 1;
        const verdict = assertOn ? (retried > 0 ? 'asserted-after-retry' : 'asserted') : (lastTap.changed === false ? 'changed-only' : 'clicked');
        return { ok: true, attempts, last: lastTap, exp, gone, verdict, retried };
      }
      if (k < ASSERT_ATTEMPTS - 1) await D.sleep(ASSERT_DELAY_MS);
    }
  }
  return {
    ok: false,
    attempts,
    last: lastTap,
    exp,
    gone,
    verdict: 'assert-failed',
    retried: attempts.filter((a) => a.tapped).length - 1,
  };
}

// 认页专用 OCR：裁掉状态栏（时间/电量/网速会变，混进锚点会让同一页认不出来）
async function ocrPage(adb, serial, lang) {
  const frame = await D.frameInfo(adb, serial);
  const w = frame.w || 1080;
  const h = frame.h || 2400;
  const trimTop = Math.round(h * 0.045);
  const shot = await D.ocrScreenshot(adb, serial, { lang, crop: { x: 0, y: trimTop, w, h: Math.max(1, h - trimTop) } });
  return { ...shot, trimTop, frame };
}

function pngSizeOf(buf) {
  try {
    return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
  } catch {
    return '?';
  }
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(2)}MB`;
}

/**
 * 构造全部工具。
 * @param {object} ctx cordis 上下文
 * @param {object} settings 已合并默认值的配置
 * @returns {Array<object>}
 */
export function buildTools(ctx, settings) {
  const adbPath = () => A.findAdbAsync(settings.adbPath);

  // 本次进程里已经进入息屏托管的设备（配置 headlessOnConnect 生效时自动加，收尾要还原）
  const provisioned = new Set();

  /** 首次接触某台设备时，按配置把它托进息屏模式（幂等，一台只做一次）。 */
  const ensureHeadless = async (adb, serial) => {
    const mode = String(settings.headless ?? 'dim');
    if (mode === 'off' || settings.headlessOnConnect === false) return null;
    if (provisioned.has(serial)) return null;
    const r = await D.headlessOn(adb, serial, { mode });
    if (r.ok) provisioned.add(serial);
    return r;
  };

  // provision:false = 只读工具（devices/state/shell/diag/mode/headless）不去改屏幕状态，
  //                按用户诉求"被操控时不发光"，仅仅"看一眼状态"不该把手机弄黑。
  const pick = async (serialArg, opts = {}) => {
    const adb = await adbPath();
    const resolved = await A.resolveSerial(adb, serialArg || undefined, { primarySerial: settings.primarySerial });
    const headless = opts.provision === false ? null : await ensureHeadless(adb, resolved.serial).catch(() => null);
    return { adb, serial: resolved.serial, device: resolved.device, all: resolved.devices, headless };
  };

  /** 收尾用：把本次托管过的设备还原回原来的显示/电源设置。 */
  const restoreAll = async () => {
    const done = [];
    if (provisioned.size === 0) return done;
    try {
      const adb = await adbPath();
      for (const serial of [...provisioned]) {
        try {
          const r = await D.headlessOff(adb, serial);
          done.push({ serial, ok: r.ok, current: r.current });
        } catch (err) {
          done.push({ serial, ok: false, err: String(err?.message ?? err) });
        }
      }
    } catch {
      /* 收尾失败不该把 dispose 也拖崩 */
    }
    provisioned.clear();
    return done;
  };

  const modeOf = (exec) => P.resolveMode(ctx, exec, { humanize: settings.humanize });

  const screenSize = async (adb, serial) => {
    const r = await shell(adb, serial, 'wm size', { timeoutMs: 10000 });
    const override = /Override size:\s*(\d+)x(\d+)/.exec(r.out);
    const phys = /Physical size:\s*(\d+)x(\d+)/.exec(r.out);
    const hit = override ?? phys;
    return hit ? { w: Number(hit[1]), h: Number(hit[2]), override: Boolean(override) } : { w: 1080, h: 2400, override: false };
  };

  const tools = [];

  // ── 设备发现 ────────────────────────────────────────────────────────────
  // 操作日志：追加一行 JSON。写失败只在结果里记一笔，绝不打断主流程。
async function audit(serial, entry) {
  try {
    const r = await TR.appendTrace(serial, entry);
    return r.ok ? undefined : 'trace 写入失败：' + r.err;
  } catch (e) {
    return 'trace 写入失败：' + e.message;
  }
}

tools.push(defineToolCompat({
    name: 'phone_devices',
    description: '列出所有已连接的 Android 设备（USB/TCP），标出主设备、型号、Android 版本与授权状态。调用任何手机工具前先看一眼，避免操作错机器。',
    parameters: {},
    output,
    async execute(_args, exec) {
      const m = modeOf(exec);
      const adb = await adbPath();
      const devices = await A.listDevices(adb);
      const lines = devices.map((d) => {
        const tag = d.serial === settings.primarySerial ? ' ← 主设备' : '';
        return `${d.serial}  ${d.state}  ${d.model || '?'}  ${d.transport}${tag}`;
      });
      const text = devices.length === 0
        ? '没有设备。检查 USB 调试是否授权，或先 `adb connect <ip>:5555`。'
        : `${devices.length} 台设备：\n${lines.join('\n')}`;
      return {
        ok: devices.length > 0,
        text: withAsk(text, m.decision),
        data: { adb, primarySerial: settings.primarySerial, devices, permission: m.perm, human: m.effective },
      };
    },
  }));

  // ── 截图 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_shot',
    description: '截取手机当前屏幕并作为图片返回（约 1.0s；`region` 只截一块约 0.85s）。`ocr:true` 顺手做 OCR（Windows 自带 WinRT，约 0.8s）拿文字+bbox；`crop`/`scale` 直接出裁剪图省 token。**返回的「画面 WxH」就是可点坐标系（含当前旋转），照它给 phone_tap 的坐标**。',
    parameters: {
      serial: { ...S, description: '设备序列号；多台设备时必须给' },
      saveTo: { ...S, description: '可选：另存到本机这个路径（默认只作为附件返回）' },
      ocr: { ...B, description: 'true = 对这张图做 OCR，返回识别到的文字与框（只认屏幕上渲染出来的字，游戏美术字可能漏）' },
      ocrLang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
      crop: { type: 'json', description: '只返回这块区域 {x,y,w,h}（截图像素坐标，即 phone_shot 报的「画面」空间）' },
      region: { type: 'json', description: '常用区域：dialog（中间弹窗）/ bottom（底部按钮栏）/ top（顶部）/ center，或 {x,y,w,h}。给了 region 就不用再算 crop；小区域会自动放大（最多 2×，不额外花 token）' },
      settle: { ...B, description: '截图前先等画面不再变化（默认关；多花 1.5–2s，动画页会等到超时后照常截）' },
      requireText: { ...S, description: '配合 settle：等稳定后再 OCR 一次，只有读到这段文字才算"页面真的到了"（可选；没给就不做）' },
      scale: { ...ZERO, description: '缩放系数（0.5 = 一半，省 token；可与 crop 同用）' },
      allowSecure: { ...B, description: '敏感页（FLAG_SECURE：密码/银行/二维码页）需要用户先同意才能继续；同意后本次带 true。完全权限的对话只问一次，其它权限每次问' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      // settle：以前这里白调了一次（结果被丢掉），所以 phone_shot{settle:true} 从来不报
      // "稳没稳 / 是不是空白"——真机实测（2026-12-01）被抓出来过。
      const settleInfo = args.settle === true
        ? await D.settleScreen(adb, serial, { maxMs: 1600, requireText: args.requireText ?? null })
        : null;
      // 先拿设备状态再截图：region 预设是"按比例"算的，必须先知道帧尺寸；
      // 而截图现在走裸帧快路径（0.86s 而不是 1.8s），所以顺序换过来不亏。
      const state = await D.deviceState(adb, serial);

      // crop / scale：在交给上下文之前就裁好（而不是把整张 1080x2400 塞进去）
      let crop = args.crop && typeof args.crop === 'object' ? args.crop : null;
      let scale = Number(args.scale ?? 1) || 1;
      let regionNote = '';
      if (!crop && args.region) {
        const rg = resolveRegion(state.size, args.region);
        if (rg && rg.ok) {
          crop = rg.crop;
          regionNote = `区域 ${rg.preset} → [${crop.x},${crop.y} ${crop.w}x${crop.h}]`;
          // 小区域自动放大：宿主对 <544×544 的图按该面积计费，放大到那个尺寸不多花 token，
          // 但 OCR 可读性明显变好（实测小字在 2× 下才认得出来）。
          if (!(Math.abs(scale - 1) > 1e-6)) {
            const shortSide = Math.min(crop.w, crop.h);
            if (shortSide > 0 && shortSide < 544) {
              scale = Math.min(2, 544 / shortSide);
              regionNote += `，放大 ${scale.toFixed(2)}×`;
            }
          }
        } else {
          regionNote = `（区域无效：${rg?.err ?? '未知'}）`;
        }
      }

      // 快路径：裁剪/缩放直接在"裸帧 → PNG"这一步做掉，省掉整屏 PNG 的 1.8s
      const shot = await D.capturePng(adb, serial, { crop, scale });
      if (!shot.ok) {
        // 敏感页：不是"截图坏了"，而是系统不让截。先问用户，不偷偷降级成读无障碍树。
        if (shot.secure === true) {
          const gate = secureGate(serial, exec, args);
          if (!gate.allowed) {
            const refusal = secureRefusal(serial, gate);
            return { ...refusal, data: { ...refusal.data, human: m.effective } };
          }
          return {
            ok: false,
            text: `已按你的同意继续，但这页**依然截不到**（FLAG_SECURE 是系统级禁止，不是权限问题）：screencap 返回 0 字节。\n改用无障碍树读它：phone_ui（看控件树）/ phone_tap_text（按文字点）/ phone_read 换成结构优先的页面；OCR 与截图类断言在这页一律不可用。\n${CL.failureLine(CL.classifyFailure({ secure: true }))}`,
            data: { serial, secure: true, code: CL.FAILURE_CODES.SECURE, consented: true, human: m.effective },
          };
        }
        return { ok: false, text: `截图失败：${shot.err ?? '未知原因'}`, data: { serial, secure: shot.secure === true, human: m.effective } };
      }
      let buf = shot.buf;
      let imgDims = `${shot.width}x${shot.height}`;
      let cropNote = '';
      if (shot.via === 'raw') {
        if (crop || Math.abs(scale - 1) > 1e-6) {
          cropNote = `裁剪 ${shot.width}x${shot.height}（源 ${shot.srcWidth}x${shot.srcHeight}${Math.abs(scale - 1) > 1e-6 ? `，缩放 ${scale}×` : ''}）`;
        }
      } else if (crop || Math.abs(scale - 1) > 1e-6) {
        // 快路径失败（例如 FLAG_SECURE 页）时退回旧逻辑，行为不变
        try {
          const png = await import('./png.js');
          const r = png.cropScalePng(shot.buf, crop, Math.abs(scale - 1) > 1e-6 ? scale : null);
          if (r.ok) {
            buf = r.buf;
            imgDims = `${r.width}x${r.height}`;
            cropNote = `裁剪 ${r.width}x${r.height}（源 ${r.srcWidth}x${r.srcHeight}）`;
          } else {
            cropNote = `（裁剪失败：${r.err}）`;
          }
        } catch (e) {
          cropNote = `（裁剪不可用：${e?.message ?? e}）`;
        }
      }

      // OCR 走**同一张 buf**，避免"图和字来自两次不同画面"
      let ocr = null;
      if (args.ocr === true) {
        ocr = await D.ocrPng(buf, { lang: args.ocrLang ?? 'zh-Hans', crop, scale });
      }

      let savePath = '';
      if (typeof args.saveTo === 'string' && args.saveTo.trim()) {
        try {
          const fs = await import('node:fs');
          fs.writeFileSync(args.saveTo.trim(), buf);
          savePath = args.saveTo.trim();
        } catch (e) {
          savePath = `（另存失败：${e?.message ?? e}）`;
        }
      }
      let attachment = null;
      let attachNote = '';
      try {
        const svc = ctx?.get?.('attachments');
        if (svc && typeof svc.saveImage === 'function') {
          attachment = await svc.saveImage.call(svc, {
            data: buf,
            mediaType: 'image/png',
            name: `phone-${serial}-${Date.now()}.png`,
          });
        } else {
          attachNote = '（宿主没有 attachments 服务，图只能落盘：可用 saveTo）';
        }
      } catch (e) {
        attachNote = `（附件提交失败：${e?.message ?? e}）`;
      }
      const settleLine = settleInfo
        ? (settleInfo.ok
          ? `稳定：${settleInfo.settled ? '已静止' : '一直在动'}` +
            `（差 ${settleInfo.delta.toFixed(2)}，${settleInfo.frames} 帧 / ${settleInfo.ms}ms）` +
            `  亮度 均值 ${settleInfo.luma.mean.toFixed(1)} / 标准差 ${settleInfo.luma.std.toFixed(1)}` +
            (settleInfo.blank ? '  ⚠️ 画面几乎全黑：这张图别当页面内容看（可能真黑屏/刚切页/FLAG_SECURE）' : '') +
            (settleInfo.note ? `  ${settleInfo.note}` : '')
          : `稳定判断失败：${settleInfo.err}`)
        : '';
      const text = [
        `${serial}  ${state.model}  Android ${state.android}`,
        `前台 ${state.topActivity || state.focus || '?'}`,
        `画面 ${state.size}（rotation ${state.rotation ?? 0}，自然 ${state.naturalSize ?? '?'}，density ${state.density}）  ${state.awake ? '亮屏' : '熄屏'}${state.locked ? ' / 锁屏' : ''}`,
        `截图 ${fmtBytes(buf.length)}  PNG ${imgDims}  ${shot.ms}ms  via ${shot.via}${regionNote ? `  ${regionNote}` : ''}${cropNote ? `  ${cropNote}` : ''}${attachNote}`,
        savePath ? `另存：${savePath}` : '',
        settleLine,
        ocr ? (ocr.ok
          ? `OCR ${ocr.lineCount} 行（${ocr.lang}，${ocr.ocrMs}ms；坐标已是画面空间，可直接喂 phone_tap）：\n${ocr.lines.slice(0, 40).map((l) => `[${l.x},${l.y} ${l.w}x${l.h}] ${l.text}`).join('\n')}`
          : `OCR 失败：${ocr.err}`) : '',
      ].filter(Boolean).join('\n');
      return {
        ok: true,
        text: withAsk(text, m.decision),
        imageAttachment: attachment,
        data: {
          serial, ms: shot.ms, via: shot.via, savePath, state, settle: settleInfo ?? null,
          png: imgDims, crop, scale, region: args.region ?? null,
          ocr: ocr && ocr.ok ? { lang: ocr.lang, lineCount: ocr.lineCount, lines: ocr.lines, ocrMs: ocr.ocrMs } : ocr,
          human: m.effective,
        },
      };
    },
  }));

  // ── 多帧拼图（一次动作的"前/后/出错现场"合成一张，省 ~70% 图像 token）──────────
  tools.push(defineToolCompat({
    name: 'phone_shots',
    description: '连拍 1–4 张并**拼成一张 2×2 联系表**返回（默认 2 张、间隔 400ms）。一次动作的"动作前 / 动作后 / 出错现场"用这一张图就够，比分开传省约 70% 图像 token；text 里给每格时间戳与"与上一格的变化距离"，能看出哪一下真变了。',
    parameters: {
      serial: { ...S, description: '设备序列号；多台设备时必须给' },
      shots: { ...ZERO, description: '连拍张数 1–4（默认 2，超过 4 只取前 4 张）' },
      gapMs: { ...ZERO, description: '相邻两张的间隔毫秒（默认 400）' },
      width: { ...ZERO, description: '拼版画布宽（默认 798；调大更清楚但更贵）' },
      region: { type: 'json', description: '只截某块区域（dialog/bottom/top/center 或 {x,y,w,h}），每格都按它裁' },
      crop: { type: 'json', description: '同 phone_shot 的 crop，优先于 region' },
      scale: { ...ZERO, description: '每格再缩放（默认 1）' },
      settle: { ...B, description: '连拍前先等画面稳住（默认关；多花 1.5–2s，动画页会超时后照常拍）' },
      saveTo: { ...S, description: '可选：拼版另存到本机这个路径' },
      allowSecure: { ...B, description: '敏感页（FLAG_SECURE）需要用户先同意；同意后本次带 true' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const n = Math.max(1, Math.min(4, Math.round(Number(args.shots ?? 2) || 2)));
      const gapMs = Math.max(0, Math.min(5000, Math.round(Number(args.gapMs ?? 400) || 400)));
      const state = await D.deviceState(adb, serial);

      // 区域解析（每张都按同一区域裁）
      let crop = args.crop && typeof args.crop === 'object' ? args.crop : null;
      let regionNote = '';
      if (!crop && args.region) {
        const rg = resolveRegion(state.size, args.region);
        if (rg?.ok) {
          crop = rg.crop;
          regionNote = ` 区域 ${rg.preset} [${crop.x},${crop.y} ${crop.w}x${crop.h}]`;
        } else {
          regionNote = ` （区域无效：${rg?.err ?? '?'}）`;
        }
      }
      const scale = Number(args.scale ?? 1) || 1;
      if (args.settle === true) await D.settleScreen(adb, serial, { maxMs: 1600 });

      const shots = [];
      const bufs = [];
      let prevSig = null;
      for (let i = 0; i < n; i += 1) {
        if (i > 0 && gapMs) await D.sleep(gapMs);
        const t0 = Date.now();
        // 快路径：裸帧 → 主机裁块 → PNG（整屏 0.86s，比 screencap -p 的 1.8s 快一倍）
        const shot = await D.capturePng(adb, serial, { crop, scale });
        if (!shot.ok) {
          if (shot.secure === true) {
            const gate = secureGate(serial, exec, args);
            if (!gate.allowed) {
              const refusal = secureRefusal(serial, gate);
              return { ...refusal, data: { ...refusal.data, shots, human: m.effective } };
            }
            return { ok: false, text: `已按你的同意继续，但第 ${i + 1} 张依然截不到（FLAG_SECURE 系统级禁止，截图必为 0 字节）——连拍在这页没有意义，改用 phone_ui / phone_tap_text。`, data: { serial, secure: true, consented: true, shots } };
          }
          return { ok: false, text: `第 ${i + 1} 张截图失败：${shot.err ?? '未知原因'}`, data: { serial, shots } };
        }
        const buf = shot.buf;
        const sig = pngSig(buf);
        const moved = prevSig && sig.ok ? D.sigDistance(prevSig, sig) : null;
        shots.push({
          index: i + 1,
          at: new Date().toISOString(),
          tookMs: Date.now() - t0,
          bytes: buf.length,
          png: `${shot.width}x${shot.height}`,
          movedFromPrev: moved === null ? null : Math.round(moved * 100) / 100,
        });
        prevSig = sig.ok ? sig : prevSig;
        bufs.push(buf);
      }

      const sheet = (await import('./sheet.js')).composeSheet(bufs, {
        width: Number(args.width ?? 798) || 798,
      });
      if (!sheet.ok) return { ok: false, text: `拼版失败：${sheet.err}`, data: { serial, shots } };

      let savePath = '';
      if (typeof args.saveTo === 'string' && args.saveTo.trim()) {
        try {
          const fs = await import('node:fs');
          fs.writeFileSync(args.saveTo.trim(), sheet.buf);
          savePath = args.saveTo.trim();
        } catch (e) {
          savePath = `（另存失败：${e?.message ?? e}）`;
        }
      }
      let attachment = null;
      let attachNote = '';
      try {
        const svc = ctx?.get?.('attachments');
        if (svc && typeof svc.saveImage === 'function') {
          attachment = await svc.saveImage.call(svc, {
            data: sheet.buf,
            mediaType: 'image/png',
            name: `phone-sheet-${serial}-${Date.now()}.png`,
          });
        } else {
          attachNote = '（宿主没有 attachments 服务，图只能落盘：可用 saveTo）';
        }
      } catch (e) {
        attachNote = `（附件提交失败：${e?.message ?? e}）`;
      }

      const cellLines = shots.map((s) => {
        const mv = s.movedFromPrev === null ? '（第一格）' : `变化 ${s.movedFromPrev}`;
        return `格 ${s.index}：${s.png}  ${fmtBytes(s.bytes)}  ${s.tookMs}ms  ${mv}`;
      });
      const text = [
        `${serial}  ${state.model}  Android ${state.android}  前台 ${state.topActivity || state.focus || '?'}`,
        `连拍 ${shots.length} 张（间隔 ${gapMs}ms）→ 拼成 ${sheet.cols}×${sheet.rows} 一格一张，共 ${sheet.width}×${sheet.height}${regionNote}`,
        ...cellLines,
        `拼版 ${fmtBytes(sheet.buf.length)}  分开传≈${sheet.singleSum} token（${shots.length}×${Math.round(sheet.singleSum / shots.length)}，已按宿主单张 1024 上限计）→ 拼版 ${sheet.sheetTokens}（省 ${sheet.savedPct}%）  拼版耗时 ${sheet.ms}ms${attachNote}`,
        savePath ? `另存：${savePath}` : '',
        '读图顺序：左→右、上→下；格 1 是最早的一张。',
      ].filter(Boolean).join('\n');
      return {
        ok: true,
        text: withAsk(text, m.decision),
        imageAttachment: attachment,
        data: {
          serial, state, shots, savePath,
          sheet: {
            width: sheet.width, height: sheet.height, cols: sheet.cols, rows: sheet.rows,
            cellTokens: sheet.cellTokens, singleSum: sheet.singleSum, sheetTokens: sheet.sheetTokens,
            savedPct: sheet.savedPct, ms: sheet.ms, bytes: sheet.buf.length,
          },
          human: m.effective,
        },
      };
    },
  }));

  // ── UI 树 ───────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_ui',
    description: '抓无障碍树并列出可点/有文字/可滚的节点（冷启动 9s、热 3s）。定位控件用 text/desc/id 过滤；点之前优先用 phone_tap_text，它会自动上溯可点击祖先。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      text: { ...S, description: '按 text 过滤（包含匹配）' },
      desc: { ...S, description: '按 content-desc 过滤（包含匹配）' },
      id: { ...S, description: '按 resource-id 过滤（包含匹配）' },
      clickableOnly: { ...B, description: '只看可点击节点' },
      limit: { ...ZERO, description: '最多列多少个，默认 140' },
      compressed: { ...B, description: '用 uiautomator --compressed（实测没更快）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const dump = await D.uiDump(adb, serial, { compressed: args.compressed === true });
      if (!dump.ok) return { ok: false, text: `UI dump 失败：${dump.err}`, data: { serial } };
      const q = {
        text: args.text,
        desc: args.desc,
        id: args.id,
        clickableOnly: args.clickableOnly === true,
      };
      const hasFilter = Boolean(args.text || args.desc || args.id || args.clickableOnly);
      const nodes = hasFilter ? D.findNodes(dump.nodes, q) : dump.nodes;
      const limit = Number.isFinite(args.limit) ? args.limit : (settings.maxUiNodes ?? 140);
      const top = await D.topActivity(adb, serial);
      const body = D.summarizeUi(nodes, limit);
      const text = `前台 ${topName(top)}｜${dump.nodes.length} 节点，命中 ${nodes.length}\n${body}`;
      return { ok: true, text: withAsk(text, m.decision), data: { serial, topActivity: top, total: dump.nodes.length, matched: nodes.length, ms: dump.ms, human: m.effective } };
    },
  }));

  // ── 点击（坐标或语义） ──────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_tap',
    description: '点屏幕。给 x/y 就直接点坐标；给 text/desc/id 就抓 UI 树、上溯到可点击祖先、点在框内的随机偏移处（拟人化时偏更多）。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      x: { ...ZERO, description: '横坐标（override 尺寸空间，不是物理尺寸）' },
      y: { ...ZERO, description: '纵坐标' },
      text: { ...S, description: '按文字匹配节点（包含匹配）' },
      desc: { ...S, description: '按 content-desc 匹配' },
      id: { ...S, description: '按 resource-id 匹配' },
      exact: { ...B, description: 'true = 精确相等，默认包含匹配' },
      index: { ...ZERO, description: '命中多个时取第几个（0 起）' },
      space: { ...S, description: '坐标空间：frame（默认，phone_shot 报的「画面」）/ physical（wm size 自然尺寸；rotation 0/2 自动换算，90°/270° 会直接报错不猜镜像）/ auto' },
      verify: { ...B, description: '点完校验效果：比前后前台 Activity + 抽样帧指纹，返回 changed/delta；默认关（多花约 0.5s）' },
      expectText: { ...S, description: '点完断言：屏上必须出现这段文字（OCR 容错匹配，能容忍 1 个字的误读）。比 verify 可靠——弹窗吞掉点击时 changed 仍为 true，但这段文字不会出现。首次失败先等 450ms 原地复判，再 ±16px 小步重试' },
      expectGone: { ...S, description: '点完断言：屏上这段文字必须消失（点弹窗按钮后判"弹窗关了"用它；与 expectText 同时给就两条都要满足）' },
      settle: { ...B, description: '点完先等画面稳住再断言（默认关：多花 1.5–2s；转场/弹窗动画多的时候开它，游戏战斗里等不到稳定会按超时继续）' },
      avoidKeyboard: { ...B, description: '点之前先查输入法：目标落在键盘覆盖区就拒绝执行（实测"按钮点了没反应"常是键盘把它盖住了）。默认关（多一次 dump）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const hasPoint = Number.isFinite(args.x) && Number.isFinite(args.y);
      const hasQuery = Boolean(args.text || args.desc || args.id);
      const next = Math.random;
      if (hasPoint) {
        const wait = m.effective ? 120 + Math.round(next() * 300) : 0;
        if (wait) await D.sleep(wait);
        const r = await tapWithAssert(adb, serial, args.x, args.y, {
          human: m.effective,
          next,
          space: args.space ?? 'frame',
          verify: args.verify === true,
          expectText: args.expectText,
          expectGone: args.expectGone,
          settle: args.settle === true,
          avoidKeyboard: args.avoidKeyboard === true,
        });
        if (!r.ok && r.verdict === 'no-op') {
          // 越界是最常见的误用（拿自然尺寸当帧尺寸点横屏），一定要让它显眼
          return {
            ok: false,
            text: `没有点：${r.err ?? '未知原因'}`,
            data: { serial, x: r.last?.x, y: r.last?.y, frame: r.last?.frame, rotation: r.last?.rotation, spaceUsed: r.last?.spaceUsed, ms: r.last?.ms, verdict: r.verdict, human: m.effective },
          };
        }
        const last = r.last;
        if (r.verdict === 'capture-blocked') {
          return {
            ok: false,
            text: withAsk(`已发出点击 (${r.attempts?.[0]?.x ?? args.x},${r.attempts?.[0]?.y ?? args.y})，但**无法判定结果**：${r.err}`, m.decision),
            data: { serial, x: r.attempts?.[0]?.x, y: r.attempts?.[0]?.y, verdict: 'capture-blocked', err: r.err, ms: last?.ms, human: m.effective },
          };
        }
        const head = `已点 (${r.attempts?.[0]?.x ?? args.x},${r.attempts?.[0]?.y ?? args.y})  帧 ${last?.frame ?? '?'}（rotation ${last?.rotation ?? 0}，space=${last?.spaceUsed ?? 'frame'}）  ${last?.ms ?? '?'}ms${m.effective ? '（拟人化：带抖动/停顿）' : ''}`;
        const verdict = last?.changed === null || last?.changed === undefined
          ? ''
          : (last.changed
            ? `\n校验：画面/前台有变化 ✓（delta ${last.delta === null || last.delta === undefined ? '?' : last.delta.toFixed(2)}；${(last.topBefore || '?').split('/').pop()} → ${(last.topAfter || '?').split('/').pop()}）`
            : `\n校验：⚠️ 已点但画面与前台都没变 —— 可能没命中（换个坐标/用 phone_tap_text），也可能只是点在了静态区域`);
        const retryLine = r.ok && r.retried > 0 && last?.x !== undefined
          ? `\n重试：前 ${r.retried} 次断言没过（界面还没画完 / 弹窗吞点击 / 坐标偏一点），最终在偏移 (${last.x - args.x},${last.y - args.y}) 生效`
          : '';
        const expLine = r.exp
          ? (r.exp.found
            ? `\n断言：屏上已出现「${args.expectText}」✓（${r.exp.best.distance === 0 ? '精确' : `容错，差 ${r.exp.best.distance} 字`}；OCR ${r.exp.lineCount} 行；${r.exp.ms}ms）`
            : `\n断言：❌ 没找到「${args.expectText}」（OCR ${r.exp.lineCount} 行；${r.exp.ms}ms）——4 次尝试都不成立，动作确实没生效`)
          : '';
        const goneLine = r.gone
          ? (r.gone.gone
            ? `\n断言：「${args.expectGone}」已从屏上消失 ✓（弹窗应已关闭）`
            : `\n断言：❌ 「${args.expectGone}」还在屏上（弹窗没关）`)
          : '';
        const settleLine = settleNote(r);
        return {
          ok: r.ok,
          text: withAsk(head + verdict + retryLine + settleLine + expLine + goneLine, m.decision),
          data: {
            serial, x: last?.x, y: last?.y, verdict: r.verdict, retried: r.retried ?? 0, attempts: r.attempts,
            frame: last?.frame, rotation: last?.rotation, spaceUsed: last?.spaceUsed,
            changed: last?.changed, hit_verified: r.ok, delta: last?.delta, topBefore: last?.topBefore, topAfter: last?.topAfter,
            expect: r.exp ? { found: r.exp.found, best: r.exp.best, lineCount: r.exp.lineCount, ms: r.exp.ms } : null,
            expectGone: r.gone ? { gone: r.gone.gone, lineCount: r.gone.lineCount } : null,
            ms: last?.ms, human: m.effective,
          },
        };
      }
      if (!hasQuery) return { ok: false, text: '要么给 x/y，要么给 text/desc/id 之一', data: { serial } };
      const hit = await D.tapByQuery(adb, serial, {
        text: args.text,
        desc: args.desc,
        id: args.id,
        contains: args.exact !== true,
        index: Number.isFinite(args.index) ? args.index : undefined,
      }, { human: m.effective, next });
      if (!hit.ok) {
        return {
          ok: false,
          text: `没点成：${hit.err}\n先看看这些候选：\n${hit.hint ?? '（无）'}`,
          data: { serial, human: m.effective },
        };
      }
      const t = hit.target;
      const text = [
        `已点 #${t.index} ${t.cls.replace(/^android\.widget\./, '')} @(${hit.x},${hit.y})`,
        t.text ? `text="${t.text.slice(0, 40)}"` : '',
        t.desc ? `desc="${t.desc.slice(0, 60)}"` : '',
        `bounds=[${t.bounds.join(',')}] ${t.clickable ? '（可点击）' : '（上溯到的祖先）'}`,
        `${hit.ms}ms`,
      ].filter(Boolean).join(' ');
      // 语义点击已经点中真实控件，不需要小步平移重试；但界面转场要时间：
      // 先等 350ms 再读，失败就再等 400ms 复判一次（实测立刻断言会读到旧页面）。
      let exp = null;
      let gone = null;
      if (args.expectText || args.expectGone) {
        for (let i = 0; i < 2; i += 1) {
          await D.sleep(i === 0 ? 350 : 400);
          exp = args.expectText ? await D.expectTextOnScreen(adb, serial, args.expectText) : null;
          gone = args.expectGone ? await D.expectTextGone(adb, serial, args.expectGone) : null;
          if ((exp && exp.ok === false) || (gone && gone.ok === false)) break;
          const okText = !exp || exp.found === true;
          const okGone = !gone || gone.gone === true;
          if (okText && okGone) break;
        }
      }
      const blocked = (exp && exp.ok === false) || (gone && gone.ok === false);
      if (blocked) {
        return {
          ok: false,
          text: withAsk(`${text}\n动作已发出，但**无法判定结果**：${(exp?.err || gone?.err || '截图/OCR 不可用')}`, m.decision),
          data: { serial, target: t, x: hit.x, y: hit.y, ms: hit.ms, verdict: 'capture-blocked', human: m.effective },
        };
      }
      const expLine = exp
        ? (exp.found
          ? `\n断言：屏上已出现「${args.expectText}」✓（${exp.best.distance === 0 ? '精确' : `容错，差 ${exp.best.distance} 字`}；OCR ${exp.lineCount} 行）`
          : `\n断言：❌ 没找到「${args.expectText}」（OCR ${exp.lineCount} 行）——动作很可能没生效`)
        : '';
      const goneLine = gone
        ? (gone.gone
          ? `\n断言：「${args.expectGone}」已从屏上消失 ✓`
          : `\n断言：❌ 「${args.expectGone}」还在屏上`)
        : '';
      return {
        ok: (!exp || exp.found === true) && (!gone || gone.gone === true),
        text: withAsk(text + expLine + goneLine, m.decision),
        data: {
          serial, target: t, x: hit.x, y: hit.y, ms: hit.ms, human: m.effective,
          expect: exp ? { found: exp.found, best: exp.best, lineCount: exp.lineCount, ms: exp.ms } : null,
          expectGone: gone ? { gone: gone.gone, lineCount: gone.lineCount } : null,
        },
      };
    },
  }));

  // ── 点文字（语义点击的快捷方式） ────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_tap_text',
    description: '按可见文字/描述点控件：自动抓 UI 树、找节点、上溯到 clickable=true 的祖先再点。**点 TextView 自己的 bounds 往往没反应**，所以别用坐标代替它。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      text: { ...S, description: '要点的文字' },
      desc: { ...S, description: '要点的 content-desc' },
      id: { ...S, description: '要点的 resource-id' },
      exact: { ...B, description: '精确匹配（默认包含）' },
      index: { ...ZERO, description: '第几个命中，0 起' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      if (!args.text && !args.desc && !args.id) return { ok: false, text: '至少给 text/desc/id 之一', data: { serial } };
      const hit = await D.tapByQuery(adb, serial, {
        text: args.text,
        desc: args.desc,
        id: args.id,
        contains: args.exact !== true,
        index: Number.isFinite(args.index) ? args.index : undefined,
      }, { human: m.effective, next: Math.random });
      const top = await D.topActivity(adb, serial);
      if (!hit.ok) {
        return {
          ok: false,
          text: `没点到 ${args.text ?? args.desc ?? args.id}：${hit.err}\n候选：\n${hit.hint ?? '（无）'}`,
          data: { serial, human: m.effective },
        };
      }
      const t = hit.target;
      return {
        ok: true,
        text: withAsk(`已点 #${t.index} @(${hit.x},${hit.y}) bounds=[${t.bounds.join(',')}] ${t.clickable ? '可点击' : '祖先'} → 现在前台 ${topName(top)} ${hit.ms}ms`, m.decision),
        data: { serial, target: t, x: hit.x, y: hit.y, topActivity: top, ms: hit.ms, human: m.effective },
      };
    },
  }));

  // ── 滑动 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_swipe',
    description: '滑动屏幕。给 direction(up/down/left/right)+distance，或给 fromX/fromY/toX/toY。拟人化时会切成多段曲线轨迹、时长不固定。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      direction: { ...S, description: 'up|down|left|right（默认 up = 内容上滚）' },
      distance: { ...ZERO, description: '滑动距离像素（默认屏幕高的 45%）' },
      durationMs: { ...ZERO, description: '总时长毫秒（默认 180–320 随机）' },
      fromX: { ...ZERO, description: '起点 X（当前旋转后的帧空间，见 phone_state 的「画面」）' },
      fromY: ZERO,
      toX: ZERO,
      toY: ZERO,
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      // 尺寸交给 device 侧按"当前旋转后的帧"算：横屏时 wm size 的自然尺寸会让起止点全落空
      const r = await D.swipe(adb, serial, undefined, {
        direction: args.direction,
        distance: args.distance,
        durationMs: args.durationMs,
        fromX: args.fromX,
        fromY: args.fromY,
        toX: args.toX,
        toY: args.toY,
        human: m.effective,
      });
      if (!r.ok) {
        return { ok: false, text: `滑不动：${r.err ?? '未知原因'}`, data: { serial, ...r, human: m.effective } };
      }
      const text = `滑动 (${r.from.x},${r.from.y}) → (${r.to.x},${r.to.y})  ${r.segments} 段  ${r.ms}ms  帧 ${r.frame ?? '?'}（rotation ${r.rotation ?? 0}）${m.effective ? '（拟人化：曲线 + 变速）' : ''}`;
      return { ok: r.ok, text: withAsk(text, m.decision), data: { serial, ...r, human: m.effective } };
    },
  }));

  // ── 按键 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_key',
    description: '按键：home/back/enter/tab/del/app_switch/power/wakeup/sleep/volume_up/volume_down/up/down/left/right/ok，或 KEYCODE_xxx，或数字。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      key: { ...S, description: '按键名', required: true },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const r = await D.key(adb, serial, args.key, { human: m.effective });
      return { ok: r.ok, text: withAsk(`按键 ${r.keycode} ${r.ms}ms`, m.decision), data: { serial, ...r, human: m.effective } };
    },
  }));

  // ── 输入文本 ────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_type',
    description: '输入文本。英文/数字走 `input text`（拟人化时分块）。**中文两条路，默认按拟人开关自动选**：拟人开（human=true）→ 拼音 + 候选条 OCR + 点候选（C，慢一点但像真人打字，实测 ≈3.9s）；拟人关（human=false 或未开）→ ADBKeyboard 广播（A，一次广播塞整串，实测 ≈0.4–0.9s，输入法用完还原）。可用 engine 强制：`pinyin`（C）｜`adbime`（A）｜`auto`（默认）。pinyin 引擎需要 pinyin 参数（全拼）；adbime 引擎不需要，但手机上要装好 ADBKeyboard。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      text: { ...S, description: '要输入的文本（engine=pinyin 时中文需要同时给 pinyin）', required: true },
      pinyin: { ...S, description: '中文的全拼，如 nihaoma（可带 \' 分隔，会去掉）。pinyin 引擎必需；adbime 引擎不用' },
      engine: { ...S, description: 'auto（默认：拟人开→pinyin，拟人关→adbime，adbime 没装则退回 pinyin）｜pinyin（拼音+候选条+OCR，≈3.9s）｜adbime（ADBKeyboard 广播，≈0.4–0.9s）｜ocr/a11y（pinyin 的两种候选条读取方式，历史参数）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const raw = String(args.text ?? '');
      // 中文/非 ASCII：按拟人开关选引擎（用户口径：拟人开→C 正常输入法，拟人关→A ADBKeyboard）
      if (/[^\x20-\x7e]/.test(raw)) {
        const want = String(args.engine ?? 'auto').toLowerCase();
        let engine = want;
        if (want === 'auto' || want === '' || want === 'ocr' || want === 'a11y') {
          // ocr/a11y 是 pinyin 引擎的历史别名，不再决定"用哪个引擎"，只决定候选条怎么读
          if (m.effective || want === 'ocr' || want === 'a11y') engine = 'pinyin';
          else engine = (await D.adbImeReady(adb, serial)) ? 'adbime' : 'pinyin';
        }
        if (engine === 'adbime') {
          const a = await D.typeAdbIme(adb, serial, { text: raw, clear: args.clear === true });
          if (a.ok) {
            return {
              ok: true,
              text: withAsk(`已输入「${raw}」：ADBKeyboard 广播（${a.bytes} 字节）${a.ms}ms${a.switched ? '｜输入法已切到 ADBKeyboard 并保持（拟人开启时会切回普通输入法）' : '（输入法本来就在 ADBKeyboard）'}${a.restored ? `，已还原成 ${a.prev}` : ''}`, m.decision),
              data: { serial, ...a, human: m.effective },
            };
          }
          if (!a.needInstall) {
            return { ok: false, text: withAsk(`ADBKeyboard 输入失败：${a.err}`, m.decision), data: { serial, ...a, human: m.effective } };
          }
          // 没装：如实说，然后退回 pinyin（如果给了拼音）
          if (!args.pinyin) {
            return {
              ok: false,
              text: withAsk(`没装 ADBKeyboard（${a.err}），而 pinyin 引擎需要拼音参数——给 pinyin，或先把 ADBKeyboard 装上`, m.decision),
              data: { serial, ...a, human: m.effective },
            };
          }
        }
        // pinyin 引擎要候选条：ADBKeyboard 没有候选条，先切回普通输入法
        const ime = await D.imeEnsureNormal(adb, serial);
        if (!ime.ok && ime.err) {
          return { ok: false, text: withAsk(`pinyin 引擎需要普通中文输入法，但${ime.err}`, m.decision), data: { serial, ...ime, human: m.effective } };
        }
        const z = await D.typeChinese(adb, serial, { text: raw, pinyin: args.pinyin, human: m.effective, engine: want === 'a11y' ? 'a11y' : 'ocr' });
        if (!z.ok) {
          const cands = (z.candidates ?? []).slice(0, 8).join(' / ');
          return {
            ok: false,
            text: withAsk(`中文没输入成（${z.engine ?? 'pinyin'} 引擎）：${z.err}${cands ? `\n候选条里看到：${cands}` : ''}`, m.decision),
            data: { serial, ...z, human: m.effective },
          };
        }
        const tt = z.t ? `｜敲字 ${z.t.type}ms · 键盘高度 ${z.t.ime}ms · 截图 ${z.t.cap}ms · OCR ${z.t.ocr}ms · 点 ${z.t.tap}ms` : '';
        return {
          ok: true,
          text: withAsk(`已输入中文「${raw}」：拼音 ${z.typed} → 候选「${z.candidate}」@(${z.tapped.x},${z.tapped.y})  引擎 ${z.engine ?? 'ocr'}  ${z.ms}ms${tt}`, m.decision),
          data: { serial, ...z, human: m.effective },
        };
      }
      const r = await D.typeText(adb, serial, raw, { human: m.effective });
      if (!r.ok) {
        const alt = (r.alternatives ?? []).map((s) => `· ${s}`).join('\n');
        return {
          ok: false,
          text: `不输入：${r.err}${alt ? `\n替代路径：\n${alt}` : ''}`,
          data: { serial, reason: r.reason ?? 'error', human: m.effective },
        };
      }
      return { ok: true, text: withAsk(`已输入 ${r.sent.length} 字符（${r.chunks} 块）${r.ms}ms`, m.decision), data: { serial, ...r, human: m.effective } };
    },
  }));

  // ── 启动应用 ────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_open_app',
    description: '启动应用：给包名（如 tv.danmaku.bili）或组件（pkg/.Activity）。**给包名时会先用 resolve-activity 解析真实入口再 am start -n**（monkey 乱撞会被别的应用接走，实测 com.v2ray.ang 曾拉出小米商店）；解析不到就报错并让你给组件。返回启动后的前台 Activity。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      app: { ...S, description: '包名或 pkg/.Activity', required: true },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const r = await D.openApp(adb, serial, args.app);
      return {
        ok: r.ok,
        text: withAsk(r.ok ? `已启动 ${args.app}（入口 ${r.component}）→ 前台 ${r.topActivity || '?'} ${r.ms}ms` : `启动失败：${r.err || r.out}`, m.decision),
        data: { serial, ...r, human: m.effective },
      };
    },
  }));

  // ── 深链 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_deeplink',
    description: '用深链直达页面（`am start -a VIEW -d <uri>`）。**中文搜索的正确做法就是它**，例如 bilibili://search?keyword=… ，省掉输不进去的中文输入。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      uri: { ...S, description: '必须带 scheme，如 bilibili://search?keyword=minecraft', required: true },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const r = await D.deeplink(adb, serial, args.uri);
      return {
        ok: r.ok,
        text: withAsk(r.ok ? `已打开深链 → 前台 ${r.topActivity || '?'} ${r.ms}ms` : `深链失败：${r.err || r.out}`, m.decision),
        data: { serial, ...r, human: m.effective },
      };
    },
  }));

  // ── 等待 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_wait',
    description: '等条件成立：activity（正则/子串匹配前台 Activity，350ms 轮询，很便宜）或 text/desc（需抓 UI 树，约 3s 一轮）；只给 ms 就是"纯等一会儿"（上限 10s）。thenTap:true 时改为"盯着屏幕等这段字出现，一出现立刻点它"——动态/轮播入口用它；但 1.4s 级别的轮播请改用 phone_carousel。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      ms: { ...ZERO, description: '只等一会儿（毫秒，上限 10000）；与其它条件互斥' },
      activity: { ...S, description: '前台 Activity 要匹配的片段' },
      text: { ...S, description: '页面上要出现的文字' },
      desc: { ...S, description: '页面上要出现的描述' },
      timeoutMs: { ...ZERO, description: '超时毫秒，默认 8000' },
      thenTap: { ...B, description: 'true = 等到 text 出现的那一刻立刻点它（只对 OCR 找字有效，约 1.2s 一轮）' },
      region: { ...S, description: 'thenTap 时只在这块区域里找：dialog/bottom/top/center 或 {x,y,w,h}' },
      expectText: { ...S, description: 'thenTap 后断言屏上出现这段文字' },
      expectGone: { ...S, description: 'thenTap 后断言这段文字消失' },
      settle: { ...B, description: '点击后先等画面稳住再断言' },
      lang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
      mode: { ...S, description: 'auto（默认，先判定）/ structure（只读无障碍树）/ ocr（只走 OCR）/ structure-only（截不到图时只能结构）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const started = Date.now();
      // 「等它出现再点」：动态入口的正解。每轮只截一小块（region），找到即点，绝不先看后点。
      if (args.thenTap === true && args.text) {
        const budget = args.timeoutMs ?? 8000;
        const deadline = started + budget;
        let frame = { ok: false, w: 0, h: 0, rotation: null };
        let region = null;
        let rounds = 0;
        let last = null;
        while (Date.now() < deadline) {
          if (!region) {
            frame = await D.frameInfo(adb, serial);
            region = resolveRegion(frame, args.region ?? null);
          }
          const f = await D.findText(adb, serial, { text: args.text, lang: args.lang, region });
          rounds++;
          if (f.ok) {
            const tap = await tapWithAssert(adb, serial, f.x, f.y, {
              human: m.effective, next: Math.random, space: 'frame',
              verify: true, expectText: args.expectText, expectGone: args.expectGone, settle: args.settle === true,
            });
            const ms = Date.now() - started;
            const lines = [
              `等到了「${args.text}」并立刻点 (${f.x},${f.y})（第 ${rounds} 轮，${ms}ms）`,
              tap.verdict === 'capture-blocked' ? `已点击但无法判定：${tap.err}` : tap.ok ? `校验：${tap.last?.changed === true ? '有变化 ✓' : '⚠️ 画面没变'}` : `没点成：${tap.last?.err ?? '?'}`,
            ];
            if (tap.exp && tap.exp.ok !== false) lines.push(tap.exp.found ? `断言：已出现「${args.expectText}」✓` : `断言：❌ 没出现「${args.expectText}」`);
            if (tap.gone && tap.gone.ok !== false) lines.push(tap.gone.gone ? `断言：「${args.expectGone}」已消失 ✓` : `断言：❌ 「${args.expectGone}」还在`);
            const sn = settleNote(tap);
            if (sn) lines.push(sn.trim());
            return { ok: tap.ok && tap.verdict !== 'capture-blocked', text: withAsk(lines.filter(Boolean).join('\n'), m.decision), data: { serial, mode: 'thenTap', rounds, ms, found: f, tap: { ok: tap.ok, verdict: tap.verdict, retried: tap.retried }, human: m.effective } };
          }
          last = f;
          await new Promise((r) => setTimeout(r, 200));
        }
        const ms = Date.now() - started;
        return {
          ok: false,
          text: withAsk(`等到超时（${budget}ms，${rounds} 轮）也没看到「${args.text}」${last?.lineCount != null ? `（每轮约 ${last.lineCount} 行 OCR）` : ''}\n如果这一页一直在动，先 phone_page identify 确认自己在哪一页，再决定等什么`, m.decision),
          data: { serial, mode: 'thenTap', rounds, ms, ok: false, human: m.effective },
        };
      }
      const r = await D.waitFor(adb, serial, {
        ms: args.ms,
        activity: args.activity,
        text: args.text,
        desc: args.desc,
        timeoutMs: args.timeoutMs,
      });
      const ms = Date.now() - started;
      // r.matched 只有"等界面/等文字"才有；纯等待（只给 ms）没有目标标签，
      // 以前会渲染成「等到 undefined」——真机实测报过这个 bug。
      const label = r.mode === 'sleep'
        ? `纯等待 ${r.waitedMs ?? ms}ms 完成`
        : `等到 ${r.matched ?? '?'}（${r.topActivity || '?'}）${ms}ms`;
      const text = r.ok ? label : `没等到：${r.err}（最后看到 ${r.last || '?'}，${ms}ms）`;
      return { ok: r.ok, text: withAsk(text, m.decision), data: { serial, ...r, ms, human: m.effective } };
    },
  }));

  // ── 轮播与动态入口 ────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_trace',
    description: '读这台手机的操作日志（只追加、不可改不可删）。action=tail 看最近 N 条，stat 看文件大小与路径，check 自检能不能改/能不能删。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      action: { ...S, description: 'tail（默认）/ stat / check' },
      n: { ...ZERO, description: 'tail 时看最近多少条，默认 30，上限 200' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const action = String(args.action ?? 'tail').toLowerCase();
      if (action === 'stat') {
        const st = TR.traceStat(serial);
        return { ok: true, text: '操作日志：' + st.file + '\n' + st.size + ' 字节，最后更新 ' + st.mtime, data: { serial, ...st, human: m.effective } };
      }
      if (action === 'check') {
        const st = TR.traceStat(serial);
        let delErr = '';
        try { fs.unlinkSync(st.file); } catch (e) { delErr = e.message; }
        const delBlocked = fs.existsSync(st.file);
        const v = TR.verifyTrace(serial);
        const lines = [];
        lines.push('删除：' + (delBlocked ? '被拒 ✓（目录 ACL 挡住 DeleteSubdirectoriesAndFiles）' : '居然删掉了 ✗'));
        lines.push('改写：Windows 上没法只靠 ACL 阻止改写（阻止了就连追加一起阻止），改成哈希链校验 —— ' + (v.ok ? '现在 ' + v.lines + ' 行全部对得上 ✓' : '第 ' + v.line + ' 行对不上 ✗ ' + v.err));
        return {
          ok: delBlocked && v.ok,
          text: '日志保护自检：\n· ' + lines.join('\n· ') + '\n· 文件：' + st.file,
          data: { serial, delBlocked, delErr, chain: v, size: st.size, human: m.effective },
        };
      }

      const t = TR.tailTrace(serial, Number.isFinite(args.n) ? args.n : 30);
      const body = t.entries.map(function (e) { return (e.at || '') + ' ' + (e.tool || e.action || '?') + ' ' + (e.ok === false ? '✗' : '✓') + ' ' + (e.brief || ''); }).join('\n');
      return { ok: true, text: '操作日志（最近 ' + t.entries.length + '/' + t.lines + ' 条）：' + t.file + '\n' + body, data: { serial, ...t, human: m.effective } };
    },
  }));

  tools.push(defineToolCompat({
    name: 'phone_carousel',
    description: '轮播/动态入口。action=track：连拍只算指纹（≈0.85s/帧）并给每张卡 OCR 贴标签，量出周期与卡片清单（学一次存起来）；action=enter：等某张卡出现就立刻点它——用指纹轮询 0.85s/轮，能追上 1.4s 换一张的轮播；action=list：看已学的卡。BA 大廳右侧那种自动轮播的入口就该用它，先截图再点必然点空。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      action: { ...S, description: 'track（默认）/ enter / list' },
      card: { ...ZERO, description: 'enter 时点第几张（用 track 给出的序号）' },
      text: { ...S, description: 'enter 时按卡片上的字找；track 里没有这张卡时退化为逐轮 OCR（1.6s/轮）' },
      region: { ...S, description: '只看这一块：dialog/bottom/top/center 或 {x,y,w,h}（轮播区建议显式给区域）' },
      count: { ...ZERO, description: 'track 采样帧数，默认 6（轮播 6 张时给 10–12 更稳）' },
      jitterMs: { ...ZERO, description: '每帧之间随机多等 0–N ms，默认 300（打散采样相位，防混叠）' },
      tolerance: { ...ZERO, description: '同一张卡的指纹阈值，默认 8（越大越容易合并成同一张）' },
      timeoutMs: { ...ZERO, description: 'enter 最多等多久，默认 20000' },
      lang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
      verify: { ...B, description: 'enter 点完后校验画面有没有变化' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const action = String(args.action ?? 'track').toLowerCase();
      // region 可能是预设名、{x,y,w,h} 或 JSON 字符串 → 统一换算成帧内矩形再交给 device 层
      let region = args.region ?? null;
      if (region) {
        const frame = await D.frameInfo(adb, serial);
        const rect = resolveRegion(frame, region);
        if (rect && rect.ok === false) return { ok: false, text: rect.err, data: { serial } };
        region = rect ? rect.crop : null;
      }
      if (action === 'list') {
        const saved = D.loadCarousel(serial);
        if (!saved.ok) return { ok: false, text: saved.err, data: { serial } };
        const lines = [`已学 ${saved.cards?.length ?? 0} 张卡（区域 ${saved.region ?? '整屏'}，周期 ${saved.periodMs ?? '?'}ms）`,
          ...(saved.cards ?? []).map((c) => `  #${c.idx} 「${c.text || '（没读出字）'}」出现 ${c.count} 次`)];
        return { ok: true, text: lines.join('\n'), data: { serial, cards: (saved.cards ?? []).map((c) => ({ idx: c.idx, text: c.text, count: c.count })) } };
      }
      if (action === 'enter') {
        const saved = D.loadCarousel(serial);
        let card = null;
        if (Number.isFinite(args.card) && saved.ok) card = (saved.cards ?? []).find((c) => c.idx === args.card) ?? saved.cards?.[args.card];
        if (!card && args.text && saved.ok) {
          card = (saved.cards ?? []).find((c) => (c.text && c.text.includes(args.text)) || (c.texts ?? []).some((t) => t.includes(args.text)));
        }
        const r = card
          ? await D.carouselEnter(adb, serial, { sig: card.sig, tolerance: args.tolerance, maxMs: args.timeoutMs ?? 20000, human: m.effective, next: Math.random, verify: args.verify === true, region: region ?? saved.region ?? null })
          : await D.carouselEnter(adb, serial, { text: args.text, region, lang: args.lang, maxMs: args.timeoutMs ?? 20000, human: m.effective, next: Math.random, verify: args.verify === true });
        if (!r.ok) {
          return {
            ok: false,
            text: withAsk(`没进去：${r.err}\n${r.hint ?? ''}\n已试 ${r.rounds} 轮：${(r.attempts ?? []).slice(-5).map((a) => (a.ok === false ? `失败(${a.err})` : `d=${a.d ?? (a.found ? '命中' : '未命中')}`)).join(' / ')}`, m.decision),
            data: { serial, mode: card ? 'sig' : 'text', rounds: r.rounds, ms: r.ms, human: m.effective },
          };
        }
        const lines = card
          ? [`等到「${card.text || `#${card.idx}`}」并点了它（第 ${r.rounds} 轮，${r.ms}ms，指纹差 ${r.distance}）`, `已点 (${r.x},${r.y})`]
          : [`等到了「${r.found}」并点了它（第 ${r.rounds} 轮，${r.ms}ms）`, `已点 (${r.x},${r.y})`];
        if (r.tap?.changed !== undefined && r.tap.changed !== null) lines.push(r.tap.changed ? '校验：画面有变化 ✓' : '校验：⚠️ 画面没变（可能卡片要加载，或点在了静态区）');
        return { ok: true, text: withAsk(lines.join('\n'), m.decision), data: { serial, mode: card ? 'sig' : 'text', rounds: r.rounds, ms: r.ms, x: r.x, y: r.y, human: m.effective } };
      }
      const r = await D.carouselTrack(adb, serial, {
        region, count: args.count, jitterMs: args.jitterMs, tolerance: args.tolerance, lang: args.lang,
      });
      if (!r.ok) return { ok: false, text: `学轮播失败：${r.err}`, data: { serial, err: r.err } };
      D.saveCarousel(serial, {
        learnedAt: Date.now(),
        region: args.region ?? null,
        periodMs: r.periodMs,
        cards: r.cards.map((c) => ({ idx: c.idx, text: c.text, texts: c.texts, count: c.count, sig: c.sig })),
      });
      const lines = [
        `学了 ${r.frames.length} 帧（${r.avgFrameMs}ms/帧，共 ${r.ms}ms），看到 ${r.distinct} 张卡${r.periodMs ? `，周期约 ${r.periodMs}ms` : '（没测出周期）'}`,
        ...r.cards.map((c) => `  #${c.idx} 「${c.text || '（没读出字）'}」出现 ${c.count} 次`),
        `相邻帧变化量：${r.pairDeltas.slice(0, 10).join(' / ')}`,
        r.hint,
        '→ 用 phone_carousel{action:"enter", card:N} 或 text:"卡片上的字" 进去（指纹轮询 ≈0.85s/轮）',
      ];
      return { ok: true, text: withAsk(lines.join('\n'), m.decision), data: { serial, distinct: r.distinct, periodMs: r.periodMs, cards: r.cards.map((c) => ({ idx: c.idx, text: c.text, count: c.count })), ms: r.ms } };
    },
  }));

  // ── 结构化读屏（WebView / 选择题） ─────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_read',
    description: '结构化读屏：一屏 OCR → 「题面 / 选项 A–D（各带可点坐标）/ 进度 N/M / 底部是否还有内容被裁」。给 WebView、问卷、选择题这类"没有无障碍节点、选项圆标和正文是散落行"的页面用；比逐行读 OCR 再手算坐标稳。tap 给选项序号时会顺手点它。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      region: { ...S, description: '只读这一块：dialog/bottom/top/center 或 {x,y,w,h}（默认整屏）' },
      crop: { ...S, description: '直接给帧内裁剪矩形（JSON {x,y,w,h}），优先于 region' },
      scale: { ...ZERO, description: '裁剪后放大倍数（默认 1）' },
      tap: { ...ZERO, description: '读出选项后点第几个（0 起）；配合 expectText 可断言' },
      expectText: { ...S, description: '点完断言屏上出现这段文字' },
      expectGone: { ...S, description: '点完断言这段文字消失' },
      settle: { ...B, description: '点之前先等画面稳住' },
      lang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
      allowSecure: { ...B, description: '敏感页（FLAG_SECURE）需要用户先同意才继续；同意后本次带 true（但这页仍然截不到，只能改走无障碍树）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      let crop = null;
      if (args.crop) {
        try {
          crop = typeof args.crop === 'string' ? JSON.parse(args.crop) : args.crop;
        } catch {
          return { ok: false, text: `crop 要给 JSON：{x,y,w,h}（收到 ${args.crop}）`, data: { serial } };
        }
      }
      if (!crop && args.region) {
        const frame = await D.frameInfo(adb, serial);
        const rect = D.rectOf(args.region, frame.w ?? frame.frameW, frame.h ?? frame.frameH);
        if (!rect.ok) return { ok: false, text: rect.err, data: { serial } };
        crop = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
      }
      const r = await D.structuredRead(adb, serial, { crop, region: crop ? undefined : args.region, scale: args.scale, lang: args.lang });
      if (!r.ok) {
        if (r.secure === true) {
          const gate = secureGate(serial, exec, args);
          if (!gate.allowed) {
            const refusal = secureRefusal(serial, gate);
            return { ...refusal, data: { ...refusal.data, human: m.effective } };
          }
          return {
            ok: false,
            text: `已按你的同意继续，但结构化读屏依赖截图，这一页**截不到**（FLAG_SECURE）。\n改用无障碍树：phone_ui 看控件树、phone_tap_text 按文字点；这一页的 OCR 类能力（phone_read / phone_find 的 OCR 路径 / expectText 断言）一律不可用。\n${CL.failureLine(CL.classifyFailure({ secure: true }))}`,
            data: { serial, secure: true, code: CL.FAILURE_CODES.SECURE, consented: true, human: m.effective },
          };
        }
        return { ok: false, text: `读屏失败：${r.err}`, data: { serial, err: r.err, secure: r.secure } };
      }
      const lines = [];
      if (r.question) lines.push(`题面：${r.question}`);
      if (r.progress) lines.push(`进度：${r.progress.num}/${r.progress.den}`);
      if (r.options.length) {
        lines.push(`选项 ${r.options.length} 个（OCR ${r.lines} 行，${r.ms}ms）：`);
        for (const o of r.options) lines.push(`  ${o.key}) ${o.text || '（圆标后面没读出字）'}  @(${o.x},${o.y}) ${o.textOnly ? '← 只有圆标，正文在下一行' : ''}`);
      } else {
        lines.push(`没拆出选项（OCR ${r.lines} 行，${r.ms}ms）。${r.hint ?? ''}`);
        // 认到"像圆标"的行但没对齐成列时，把原文列出来 —— 让调用方自己判断是不是选择题，
        // 而不是悄悄把噪声当选项返回（2026-12-01 实测 phone_read 在 BA 造过 2 个假选项）。
        if (r.suspectedOptions?.length) {
          lines.push(`疑似圆标行（未对齐，别当选项用）：${r.suspectedOptions.map((o) => `${o.key}) ${o.text}`.slice(0, 60)).join(' | ')}`);
        }
      }
      if (r.lowConfidence) lines.push('⚠️ lowConfidence：认到圆标但不成列，这一屏大概率不是选择题页');
      if (r.truncated) lines.push('⚠️ 最后一行贴到画面底：下面可能还有选项没读到');
      if (r.leftovers?.length) lines.push(`其它行：${r.leftovers.map((x) => x.text).join(' | ').slice(0, 200)}`);
      let tapInfo = null;
      if (Number.isFinite(args.tap)) {
        const opt = r.options[args.tap];
        if (!opt) return { ok: false, text: `没有第 ${args.tap} 个选项（共 ${r.options.length} 个）\n${lines.join('\n')}`, data: { serial } };
        const tap = await tapWithAssert(adb, serial, opt.cx ?? opt.x, opt.cy ?? opt.y, {
          human: m.effective, next: Math.random, space: 'frame', verify: true,
          expectText: args.expectText, expectGone: args.expectGone, settle: args.settle === true,
        });
        tapInfo = { idx: args.tap, key: opt.key, ok: tap.ok, verdict: tap.verdict };
        lines.push(`\n已点 ${opt.key}) (${tap.last?.x ?? opt.cx},${tap.last?.y ?? opt.cy})  ${tap.ok ? '✓' : `✗ ${tap.last?.err ?? ''}`}`);
        if (tap.exp && tap.exp.ok !== false) lines.push(tap.exp.found ? `断言：已出现「${args.expectText}」✓` : `断言：❌ 没出现「${args.expectText}」`);
        if (tap.gone && tap.gone.ok !== false) lines.push(tap.gone.gone ? `断言：「${args.expectGone}」已消失 ✓` : `断言：❌ 「${args.expectGone}」还在`);
      }
      return { ok: true, text: withAsk(lines.join('\n'), m.decision), data: { serial, question: r.question, options: r.options.map((o) => ({ key: o.key, text: o.text, x: o.x, y: o.y, cx: o.cx, cy: o.cy })), suspectedOptions: r.suspectedOptions ?? null, lowConfidence: r.lowConfidence === true, progress: r.progress, truncated: r.truncated, tap: tapInfo, ms: r.ms, human: m.effective } };
    },
  }));

  // ── 状态 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_state',
    description: '看一眼设备状态：前台 Activity、亮屏/熄屏/锁屏、型号与 Android 版本、尺寸与 density、电量与供电、display 数量。locked=true 表示熄屏或锁屏，此时别盲点。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      motion: { ...B, description: '顺带做一次两帧差分（判断画面是否在动，约 1.2s）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial, device } = await pick(args.serial, { provision: false });
      const st = await D.deviceState(adb, serial);
      let motion = null;
      if (args.motion === true) motion = await D.motionProbe(adb, serial);
      const lines = [
        `${serial}  ${st.model}  Android ${st.android}（SDK ${st.sdk}）  ${device.transport}`,
        `前台 ${st.topActivity || '?'}`,
        st.locked ? '**LOCKED**（熄屏或锁屏 → 先唤醒/解锁，别盲点）' : '已亮屏未锁屏',
        `帧 ${st.size}（rotation ${st.rotation ?? 0}） ＝ inputspace ＝ logical；physical(自然) ${st.naturalSize ?? '?'}  density ${st.density}  display 数: ${st.displayCount ?? '?'}`,
        `电量 ${st.battery}%  AC ${st.acPowered ? '在充' : '否'}  USB ${st.usbPowered ? '在' : '否'}`,
      ];
      if (motion) {
        lines.push(motion.ok
          ? `画面运动量 ${motion.score.toFixed(2)}（阈值 ${motion.threshold}）→ ${motion.score >= motion.threshold ? '在动' : '静止'}`
          : `运动检测失败：${motion.err}`);
      }
      return {
        ok: true,
        text: withAsk(lines.join('\n'), m.decision),
        data: {
          serial, state: st, motion,
          frame: st.size, rotation: st.rotation ?? 0, logical: st.size, inputspace: st.size, physical: st.naturalSize ?? null,
          human: m.effective,
        },
      };
    },
  }));

  // ── 兜底 shell ──────────────────────────────────────────────────────────
  const BLOCKED = [
    { re: /\/sdcard\/DCIM|\/DCIM|\bcom\.miui\.gallery\b/i, why: '相册是硬黑名单（用户要求，里面有未删的私人物件）' },
    { re: /\brm\s+-rf\s+\/sdcard\b|\brm\s+-rf\s+\/data\b/i, why: '拒绝整盘 rm -rf' },
    { re: /\bpm\s+(uninstall|clear)\b.*\b(tv\.danmaku\.bili|com\.android\.settings)\b/i, why: '拒绝卸载/清数据的破坏性操作' },
    { re: /\b(factory_reset|reboot\s+bootloader|flash|dd\s+if=)/i, why: '拒绝刷机/重置类操作' },
  ];

  tools.push(defineToolCompat({
    name: 'phone_shell',
    description: '在设备上跑一条 shell 命令（整条作为一个参数交给设备 sh，管道可用）。相册/DCIM、整盘 rm、卸载、刷机类命令会被直接拒绝。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      cmd: { ...S, description: '要执行的命令', required: true },
      timeoutMs: { ...ZERO, description: '超时毫秒，默认 60000（上限 300000）。被 kill 时会返回已收到的输出并标 ⏱ 超时' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial, { provision: false });
      const cmd = String(args.cmd ?? '');
      for (const rule of BLOCKED) {
        if (rule.re.test(cmd)) {
          return { ok: false, text: `拒绝执行：${rule.why}`, data: { serial, blocked: true, human: m.effective } };
        }
      }
      const asked = Number(args.timeoutMs ?? 60000);
      const budget = Math.max(1000, Math.min(300000, Number.isFinite(asked) ? asked : 60000));
      const r = await shell(adb, serial, cmd, { timeoutMs: budget });
      // ⚠️ 超时被 kill 时 code 是 null、输出只有半截。必须把这件事说出来，
      //    否则调用方会以为"命令没输出 / 手机卡死"（实测被吐槽过）。
      const head = r.timedOut
        ? `⏱ 超时（${budget}ms 到点，下面是截止时已收到的输出；命令可能还在手机里继续跑）`
        : '';
      const text = [
        `$ ${cmd}`,
        head,
        r.out ? `--- out ---\n${r.out.slice(0, 4000)}` : (r.timedOut ? '（超时前没有收到任何输出）' : '（无输出）'),
        r.err ? `--- err ---\n${r.err.slice(0, 2000)}` : '',
        r.timedOut ? `⏱ 超时 ${r.ms}ms（truncated=true；命令可能还在设备上跑）` : `exit=${r.code} ${r.ms}ms`,
      ].filter(Boolean).join('\n');
      return {
        ok: r.ok,
        text: withAsk(text, m.decision),
        data: {
          serial, code: r.code, timedOut: r.timedOut === true, truncated: r.timedOut === true,
          timeoutMs: budget, out: r.out.slice(0, 8000), err: r.err, ms: r.ms, human: m.effective,
        },
      };
    },
  }));

  // ── OKR/OCR 找字 ────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_find',
    description: '在屏幕上用 OCR 找一段文字，直接给出可点的中心坐标（默认顺带点下去并校验）。比 phone_ui 更适用于 Unity/游戏/画布类界面（那里无障碍树是空的）。pick:"button" 时改为"认出弹窗按钮并点它"——不再依赖估出来的坐标。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      text: { ...S, description: '要寻找的文字（归一化后包含匹配：全角/半角、空白都会被拉平）' },
      index: { type: 'number', description: '同样文字在同屏出现多处时点第几个（0 起，默认 0＝最匹配/最靠上那处）' },
      region: { ...S, description: '只在这块区域里找：dialog/bottom/top/center，或 {x,y,w,h}（帧空间）。同名文字分不清时用它' },
      pick: { ...S, description: 'button = 当成弹窗按钮来找（按钮文字可省略：省略就取排序最高、最可能是主按钮的那个）' },
      fuzzy: { ...B, description: 'true = 容错匹配（容忍 1 个字的 OCR 误读），默认关' },
      tap: { ...B, description: '默认 true：找到就直接点它的中心（点完校验）' },
      verify: { ...B, description: 'tap 时是否校验效果，默认 true' },
      expectText: { ...S, description: '点完断言屏上出现这段文字（失败会自动小步重试）' },
      expectGone: { ...S, description: '点完断言这段文字消失（点弹窗按钮后判"弹窗关了"用它）' },
      settle: { ...B, description: '点完先等画面稳住再断言（默认关：多花 1.5–2s；转场多时开）' },
      lang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const pickButton = String(args.pick ?? '').toLowerCase() === 'button';
      // mode：auto 先判定这屏该怎么读（结构 vs OCR）；structure 只读树；ocr 只走 OCR
      let modeWant = String(args.mode ?? 'auto').toLowerCase();
      let modeInfo = null;
      let dumpOnce = null;
      if (modeWant !== 'ocr') {
        const d0 = await D.uiDump(adb, serial, { cache: true });
        if (d0.ok) {
          dumpOnce = d0;
          modeInfo = D.decideMode({ nodes: d0.nodes, frameW: d0.frame?.w, frameH: d0.frame?.h });
          if (modeWant === 'auto') modeWant = modeInfo.mode;
        }
      }
      if (modeWant === 'structure-only') {
        return { ok: false, text: `这一页只能读结构：${modeInfo?.reason ?? '截图不可用'}${args.text ? `（要找的「${args.text}」请用 phone_tap_text 或 phone_ui）` : ''}`, data: { serial, mode: modeInfo, human: m.effective } };
      }
      if (modeWant === 'structure') {
        const want = String(args.text ?? '').trim();
        const nodes = dumpOnce?.nodes ?? [];
        const exact = nodes.filter((n) => n.text && n.text === want);
        const hit = exact.length ? exact[args.index ? Number(args.index) : 0] : nodes.find((n) => n.text && n.text.includes(want));
        if (hit) {
          const cx = Math.round((hit.x1 ?? hit.x ?? 0) + (hit.w ?? 0) / 2);
          const cy = Math.round((hit.y1 ?? hit.y ?? 0) + (hit.h ?? 0) / 2);
          const tap = args.tap === false ? { ok: true, skipped: true } : await D.tapPoint(adb, serial, cx, cy, { verify: args.verify !== false, expectText: args.expectText, expectGone: args.expectGone, settle: args.settle === true });
          return {
            ok: tap.ok !== false,
            text: `结构模式命中「${hit.text}」：(${cx},${cy}) 框 [${hit.x1 ?? hit.x},${hit.y1 ?? hit.y} ${hit.w}x${hit.h}]${args.tap === false ? '（只报位置，没点）' : ` 点击${tap.ok ? '成功' : '失败'}：${tap.err ?? tap.changedText ?? ''}`}`,
            data: { serial, mode: modeInfo, node: hit, tap, human: m.effective },
          };
        }
        if (!modeWant.includes('only')) modeWant = 'ocr'; // 结构里没有 → 退回 OCR 并说明
      }
      const r = await D.findText(adb, serial, {
        text: args.text,
        lang: args.lang,
        region: args.region,
        pick: pickButton ? 'button' : 'text',
        fuzzy: args.fuzzy === true,
      });
      if (!r.ok) {
        const buttons = (r.buttons ?? []).map((b) => `${b.word}@(${b.cx},${b.cy})${b.kind === 'confirm' ? '★' : ''}`).join(' | ');
        const cls = CL.classifyFailure({ err: r.err, stage: r.stage, secure: r.secure, canvas: r.a11y?.thin === true });
        const text = `没找到「${args.text ?? '（任意按钮）'}」：${r.err}${buttons ? `\n候选按钮：${buttons}` : ''}${CL.failureLine(cls)}`;
        return { ok: false, text: withAsk(text, m.decision), data: { serial, ...r, classify: cls, human: m.effective } };
      }
      // index：同名文字有好几处时点第 N 处（0 起）。findText 只给"最像的一行"当主目标，
      // 但把前 6 个字面命中放在 matches 里，这里按 index 取——
      // 以前 index 只写在参数表里、没参与点击，所以"点第 2 个"永远是点第一个。
      const wantIdx = Number.isFinite(args.index) ? Math.max(0, Math.trunc(args.index)) : 0;
      const pickMatch = wantIdx > 0 ? r.matches?.[wantIdx] : null;
      const tx = pickMatch ? Math.round(pickMatch.x + (pickMatch.w ?? 0) / 2) : r.x;
      const ty = pickMatch ? Math.round(pickMatch.y + (pickMatch.h ?? 0) / 2) : r.y;
      const lines = [
        pickButton
          ? `认出按钮「${r.button.word}」(${r.button.kind}) 中心 (${r.x},${r.y}) 框 [${r.box.x},${r.box.y} ${r.box.w}x${r.box.h}]  来源：${r.buttonSource === 'a11y' ? '无障碍树（OCR 没读出这个按钮）' : 'OCR'}`
          : `找到「${args.text}」：${r.matchCount} 行命中，中心 (${r.x},${r.y})，框 [${r.box.x},${r.box.y} ${r.box.w}x${r.box.h}]`,
        r.matches?.[0] ? `首行：${r.matches[0].text}` : '',
        wantIdx > 0 && !pickMatch && !pickButton ? `⚠️ 要第 ${wantIdx + 1} 处，但只返回了 ${r.matches?.length ?? 0} 处候选（matches 最多 6 个），先按主目标点` : '',
        wantIdx > 0 && pickMatch ? `选第 ${wantIdx + 1} 处：${pickMatch.text} @(${tx},${ty})` : '',
        r.progress ? `进度：${r.progress.num}/${r.progress.den}` : '',
        r.a11yCache ? `树复用：${Math.round(r.a11yCache.ageMs / 100) / 10}s 前读的，画面差 ${r.a11yCache.delta}（省下一次 ${2500 - 750}ms 级 dump）` : '',
        `帧 ${r.frame ?? '?'}（rotation ${r.rotation ?? 0}）  OCR ${r.ocrMs}ms  ${r.ms}ms`,
      ].filter(Boolean);
      let tap = null;
      if (args.tap !== false) {
        tap = await tapWithAssert(adb, serial, tx, ty, {
          human: m.effective,
          next: Math.random,
          space: 'frame',
          verify: args.verify !== false,
          expectText: args.expectText,
          expectGone: args.expectGone,
          settle: args.settle === true,
        });
        const last = tap.last ?? {};
        if (tap.verdict === 'capture-blocked') {
          lines.push(`已发出点击，但**无法判定结果**：${tap.err}`);
        } else {
        lines.push(tap.ok
          ? `已点 (${tap.attempts?.[0]?.x ?? r.x},${tap.attempts?.[0]?.y ?? r.y})${last.changed === true ? ' 校验：有变化 ✓' : last.changed === false ? ' 校验：⚠️ 已点但画面没变 —— 可能没命中' : ''}${tap.retried > 0 ? `（前 ${tap.retried} 次断言没过，偏移重试后才生效）` : ''}`
          : `没点成：${last.err ?? '未知原因'}`);
        if (tap.exp && tap.exp.ok !== false) lines.push(tap.exp.found ? `断言：已出现「${args.expectText}」✓` : `断言：❌ 没出现「${args.expectText}」（4 次尝试都不成立）`);
        if (tap.gone && tap.gone.ok !== false) lines.push(tap.gone.gone ? `断言：「${args.expectGone}」已消失 ✓（弹窗已关）` : `断言：❌ 「${args.expectGone}」还在（弹窗没关）`);
        const sn = settleNote(tap);
        if (sn) lines.push(sn.trim());
        }
      }
      return {
        ok: tap === null ? true : tap.ok && tap.verdict !== 'capture-blocked',
        text: withAsk(lines.join('\n'), m.decision),
        data: { serial, ...r, tap: tap ? { ok: tap.ok, verdict: tap.verdict, retried: tap.retried, attempts: tap.attempts, expect: tap.exp ? { found: tap.exp.found } : null, expectGone: tap.gone ? { gone: tap.gone.gone } : null } : null, human: m.effective },
      };
    },
  }));

  // ── 页面身份：只用"屏上有哪些字"认页，不绑坐标 ─────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_page',
    description: '认页面：learn=把当前这屏学成一页（只记文字锚点，不记位置，换主题/换分辨率也认得出）；identify=当前这屏像不像学过的某页；list/forget=管理；goHome=反复返回直到认出指定锚点页。动态入口流程必须先 identify 再动手。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      action: { ...S, description: 'learn | identify | list | forget | goHome（默认 identify）' },
      name: { ...S, description: 'learn/forget/goHome 用的页面名（如 "大廳"、"活動關卡"）' },
      maxSteps: { ...ZERO, description: 'goHome 最多按几次返回，默认 6' },
      lang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial, { provision: false });
      const action = String(args.action ?? 'identify').toLowerCase();

      if (action === 'list') {
        const pages = ID.loadPages(serial);
        const lines = pages.length
          ? pages.map((p) => `${p.name}：${p.anchors.length} 个锚点（${p.learnedAt?.slice(5, 16) ?? '?'}）→ ${p.anchors.slice(0, 4).join(' / ')}${p.anchors.length > 4 ? ' …' : ''}`)
          : ['还没有学过任何页面：先用 action:"learn" + name 学一页（建议先学"入口最多/最先出现"的那一页当锚点）'];
        return { ok: true, text: withAsk(lines.join('\n'), m.decision), data: { serial, pages, human: m.effective } };
      }

      if (action === 'forget') {
        if (!args.name) return { ok: false, text: 'forget 要给 name', data: { serial, human: m.effective } };
        const r = ID.forgetPage(serial, args.name);
        return { ok: true, text: `删掉「${args.name}」（剩 ${r.left} 页）`, data: { serial, ...r, human: m.effective } };
      }

      const shot = await ocrPage(adb, serial, args.lang);
      if (!shot.ok) return { ok: false, text: `OCR 失败（截图/识别不可用）：${shot.err}`, data: { serial, stage: 'ocr', err: shot.err, human: m.effective } };

      if (action === 'learn') {
        if (!args.name) return { ok: false, text: 'learn 要给 name（比如 "大廳"）', data: { serial, human: m.effective } };
        let page;
        try {
          page = ID.makePage(args.name, shot.lines);
        } catch (e) {
          return { ok: false, text: `学不了：${e.message}`, data: { serial, lineCount: shot.lineCount, human: m.effective } };
        }
        ID.upsertPage(serial, page);
        return {
          ok: true,
          text: withAsk(`已学「${page.name}」：${page.anchors.length} 个锚点（纯文字，不含位置）\n${page.anchors.join(' / ')}`, m.decision),
          data: { serial, page, file: ID.pagesFile(serial), human: m.effective },
        };
      }

      const pages = ID.loadPages(serial);
      const res = ID.identifyPage(pages, shot.lines);

      if (action === 'gohome') {
        const name = args.name ?? ID.mostCommonPage(pages)?.name;
        if (!name) return { ok: false, text: '还没有学过的页面可当锚点，先 learn 一页', data: { serial, human: m.effective } };
        const anchor = ID.loadPages(serial).find((p) => p.name === name);
        if (!anchor) return { ok: false, text: `没学过「${name}」这一页`, data: { serial, human: m.effective } };
        const steps = [];
        let cur = ID.identifyAgainst(anchor, shot.lines);
        if (cur.hit) return { ok: true, text: `已经在「${name}」了（${cur.matchedCount}/${anchor.anchors.length} 锚点）`, data: { serial, at: name, steps, human: m.effective } };
        const max = args.maxSteps ?? 6;
        for (let i = 0; i < max; i++) {
          await D.key(adb, serial, 'back');
          const s = await ocrPage(adb, serial, args.lang);
          if (!s.ok) { steps.push({ step: i + 1, action: 'back', ok: false, err: s.err }); break; }
          cur = ID.identifyAgainst(anchor, s.lines);
          steps.push({ step: i + 1, action: 'back', score: cur.score, hit: cur.hit, top: s.lines[0]?.text?.slice(0, 24) ?? null });
          if (cur.hit) return { ok: true, text: withAsk(`按了 ${i + 1} 次返回，回到「${name}」（${cur.matchedCount}/${anchor.anchors.length} 锚点）`, m.decision), data: { serial, at: name, steps, human: m.effective } };
        }
        return {
          ok: false,
          text: withAsk(`按了 ${max} 次返回仍未认出「${name}」（最高相似 ${Math.round((cur.score ?? 0) * 100)}%）。\n可能：这一页锚点没学全 / 中间有大弹窗挡住了 / 该页根本回不去——先 identify 看现在像哪一页`, m.decision),
          data: { serial, at: name, steps, human: m.effective },
        };
      }

      // identify
      if (!pages.length) return { ok: true, text: withAsk('还没学过任何页面（先 learn 一页再 identify）', m.decision), data: { serial, ok: false, pages: 0, human: m.effective } };
      const head = res.ok
        ? `认出：**${res.best.name}**（${res.best.matchedCount}/${ID.loadPages(serial).find((p) => p.name === res.best.name)?.anchors.length ?? '?'} 锚点，相似度 ${Math.round(res.best.score * 100)}%）`
        : `不像任何学过的页面（最高 ${res.best?.name ?? '?'} ${Math.round((res.best?.score ?? 0) * 100)}%）`;
      const alt = res.all.slice(1, 3).map((a) => `${a.name} ${Math.round(a.score * 100)}%`).join(' / ');
      const detail = res.best ? `命中：${res.best.matched.slice(0, 5).join(' / ') || '（无）'}${res.best.missed.length ? `\n没命中：${res.best.missed.slice(0, 4).join(' / ')}` : ''}` : '';
      return {
        ok: true,
        text: withAsk([head, alt ? `次选：${alt}` : '', detail, `OCR ${shot.lineCount} 行  ${shot.ms}ms`].filter(Boolean).join('\n'), m.decision),
        data: { serial, identified: res.ok ? res.best : null, scores: res.all, lineCount: shot.lineCount, human: m.effective },
      };
    },
  }));

  // ── 入口点击：文字 → 无障碍 → 滑动后再试 ────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_enter',
    description: '点一个"入口"（卡片/按钮/列表行），三段式兜底：①先读无障碍树按文字点（普通 App 最省最准，一次 dump 就够）②不行再 OCR 找字点（画布类界面）③还不行就滑动列表重试一次。画布包名会被记住，10 分钟内不再白读树。三段都失败会明确报"失败类型/可重试/建议"，而不是假装点了。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      text: { ...S, description: '入口上的文字（如「活動關卡」「立即前往」）' },
      region: { ...S, description: '只在某区域找：dialog/bottom/top/center 或 {x,y,w,h}' },
      swipe: { ...B, description: '失败后是否滑动列表再试一次，默认 true' },
      expectText: { ...S, description: '点完断言屏上出现这段文字' },
      expectGone: { ...S, description: '点完断言这段文字消失' },
      settle: { ...B, description: '点完先等画面稳住再断言' },
      lang: { ...S, description: 'OCR 语言，默认 zh-Hans' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      if (!args.text) return { ok: false, text: '要给 text（入口上的文字）', data: { serial, human: m.effective } };
      const tries = [];
      const frame = await D.frameInfo(adb, serial);
      const region = args.region ? resolveRegion(frame, args.region) : null;

      // 1) 无障碍树**先**试。
      //    普通 App（设置/B站/微信…）的真实控件都在树里：一次 dump（缓存 0.73s，冷 2.6s）
      //    就能点到，省掉"整屏截图 1.0s + OCR 0.75s"，而且点的是节点的真实中心而不是文字墨迹。
      //    画布类界面（Unity/WebView）树里没有细节点：tapByQuery 会把它记进本地画布缓存，
      //    10 分钟内对同一个包直接跳过，不再白读 dump。
      const q = await D.tapByQuery(adb, serial, { text: args.text, contains: true }, { human: m.effective, next: Math.random, skipCanvas: true })
        .catch((e) => ({ ok: false, err: String(e?.message ?? e) }));
      if (q.ok) {
        const a = await assertAfter(adb, serial, args);
        const done = a.blocked ? null : (!a.exp || a.exp.found === true) && (!a.gone || a.gone.gone === true);
        const lines = [
          `[无障碍] 点了「${args.text}」(${q.x},${q.y}) ${q.ms}ms${q.target?.text ? `　节点：${q.target.text}` : ''}${done ? ' ✓' : ''}`,
        ];
        if (a.exp && a.exp.ok !== false) lines.push(a.exp.found ? `断言：已出现「${args.expectText}」✓` : `断言：❌ 没出现「${args.expectText}」`);
        if (a.gone && a.gone.ok !== false) lines.push(a.gone.gone ? `断言：「${args.expectGone}」已消失 ✓` : `断言：❌ 「${args.expectGone}」还在`);
        if (a.blocked) lines.push(`无法判定：${a.exp?.err || a.gone?.err || '截图/OCR 不可用'}`);
        tries.push({ via: 'a11y', x: q.x, y: q.y, ok: Boolean(done), verdict: a.blocked ? 'capture-blocked' : (done ? 'asserted' : 'assert-failed') });
        if (done === true || a.blocked) {
          return { ok: Boolean(done), text: withAsk(lines.join('\n'), m.decision), data: { serial, tries, human: m.effective } };
        }
        // 点到了但断言没过：不要偷偷换渠道再点一次（那会变成"多点了一下"），直接说清楚
        return {
          ok: false,
          text: withAsk(`${lines.join('\n')}\n点了但没看到预期结果——可能同名元素有多个（用 region/index 收敛）或这个入口的命中区不是文字本身。${CL.failureLine(CL.classifyFailure({ verdict: 'assert-failed' }))}`, m.decision),
          data: { serial, tries, human: m.effective },
        };
      }
      tries.push({ via: 'a11y', ok: false, err: q.err ?? '没命中', skipped: q.skipped ?? null });

      // 2) OCR 找字点（画布类界面、或树里没有这个字时）
      let f = await D.findText(adb, serial, { text: args.text, lang: args.lang, region });
      if (f.ok) {
        const tap = await tapWithAssert(adb, serial, f.x, f.y, { human: m.effective, next: Math.random, space: 'frame', verify: true, expectText: args.expectText, expectGone: args.expectGone, settle: args.settle === true });
        tries.push({ via: 'ocr', x: f.x, y: f.y, ok: tap.ok, verdict: tap.verdict });
        const done = tap.verdict === 'capture-blocked' ? null : tap.ok && (!tap.exp || tap.exp.found === true) && (!tap.gone || tap.gone.gone === true);
        const lines = [`[OCR] 点了「${args.text}」(${f.x},${f.y})${done ? ' ✓' : ''}${tap.verdict === 'capture-blocked' ? `，但无法判定：${tap.err}` : ''}${tap.retried ? `（偏移重试 ${tap.retried} 次）` : ''}`];
        if (tap.exp && tap.exp.ok !== false) lines.push(tap.exp.found ? `断言：已出现「${args.expectText}」✓` : `断言：❌ 没出现「${args.expectText}」`);
        if (tap.gone && tap.gone.ok !== false) lines.push(tap.gone.gone ? `断言：「${args.expectGone}」已消失 ✓` : `断言：❌ 「${args.expectGone}」还在`);
        if (done === true || tap.verdict === 'capture-blocked') {
          return { ok: Boolean(done), text: withAsk(lines.join('\n'), m.decision), data: { serial, tries, tap: { ok: tap.ok, verdict: tap.verdict }, human: m.effective } };
        }
        // 点到了但断言没过：不要偷偷换渠道再点一次（那会变成"多点了一下"），直接说清楚
        return {
          ok: false,
          text: withAsk(`${lines.join('\n')}\n点了但没看到预期结果——可能同名元素有多个（用 region/index 收敛）或这个入口的命中区不是文字本身。`,
            m.decision),
          data: { serial, tries, tap: { ok: tap.ok, verdict: tap.verdict }, human: m.effective },
        };
      } else {
        tries.push({ via: 'ocr', ok: false, err: f.err });
      }

      // 3) 滑动一下列表再试一次（列表里的入口常常在屏幕外）
      //    注意：无障碍那一段已经放在最前面了（见函数开头），这里不再重复读树——
      //    画布类界面读树也没用，普通 App 第一步就已经点到了。
      if (args.swipe !== false) {
        await D.swipe(adb, serial, null, { direction: 'up', distance: Math.round((frame.h ?? 1080) * 0.35) }).catch(() => null);
        await new Promise((r) => setTimeout(r, 400));
        f = await D.findText(adb, serial, { text: args.text, lang: args.lang, region });
        if (f.ok) {
          const tap = await tapWithAssert(adb, serial, f.x, f.y, { human: m.effective, next: Math.random, space: 'frame', verify: true, expectText: args.expectText, expectGone: args.expectGone });
          tries.push({ via: 'ocr+swipe', x: f.x, y: f.y, ok: tap.ok, verdict: tap.verdict });
          return { ok: tap.ok, text: withAsk(`[OCR·滑动后] 点了「${args.text}」(${f.x},${f.y})${tap.ok ? ' ✓' : ' ✗'}`, m.decision), data: { serial, tries, human: m.effective } };
        }
        tries.push({ via: 'ocr+swipe', ok: false, err: f.err });
      }

      const cls = CL.classifyFailure({ err: '都失败了', tries });
      return {
        ok: false,
        text: withAsk(`都失败了（${args.swipe !== false ? '无障碍 / OCR / 滑动后 OCR' : '无障碍 / OCR，滑动已关'}）：\n${tries.map((t) => `- ${t.via}：${t.ok ? '成功' : t.err ?? '没命中'}`).join('\n')}\n说明这个入口不是"一段文字+一次点击"能触发的（轮播到位才出现、或命中区不是文字本身）。先 phone_page identify 看在哪一页，或改用 phone_wait thenTap 等它稳定出现。${CL.failureLine(cls)}`, m.decision),
        data: { serial, tries, classify: cls, human: m.effective },
      };
    },
  }));

  // ── 等画面静下来 ────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_wait_idle',
    description: '等画面停下来（连续两帧平均差 < threshold 且持续 quietMs）。截图/点击前等动画结束用它，比固定的 sleep 稳。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      timeoutMs: { ...ZERO, description: '最多等多久，默认 8000' },
      quietMs: { ...ZERO, description: '要连续静止多久才算 idle，默认 600' },
      threshold: { ...ZERO, description: '判定"还在动"的平均差阈值，默认 0.6（越小越敏感）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial);
      const r = await D.waitIdle(adb, serial, {
        timeoutMs: args.timeoutMs,
        quietMs: args.quietMs,
        threshold: args.threshold,
      });
      const text = r.ok
        ? (r.idle
          ? `画面已静止（差分 ${r.score}，${r.frames} 帧，${r.ms}ms）`
          : `画面一直在动：${r.err}`)
        : `等不动：${r.err}`;
      return { ok: r.ok && r.idle !== false, text: withAsk(text, m.decision), data: { serial, ...r, human: m.effective } };
    },
  }));

  // ── 拟人化开关 ──────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_mode',
    description: '查询/设置拟人化操作（默认关闭；只在用户明确同意后开启，且仅本会话有效）。human=true 开启，false 关闭，不给参数就是查询。',
    parameters: {
      human: { ...B, description: 'true 开启拟人化，false 关闭' },
      reset: { ...B, description: 'true = 回到"未决定"（下次会重新询问）' },
      serial: { ...S, description: '设备序列号（切换输入法时用）' },
    },
    output,
    async execute(args, exec) {
      const key = P.sessionKey(exec);
      const state = P.stateOf(key);
      const perm = P.detectPermission(ctx, exec);
      if (args.reset === true) {
        state.human = null;
        state.askedFull = false;
        state.askedCount = 0;
      } else if (typeof args.human === 'boolean') {
        P.setHuman(key, args.human);
      }
      const effective = state.human === null ? settings.humanize === true : state.human;
      const decision = P.askDecision(state, perm);
      // 输入法跟着拟人开关走（用户口径）：拟人关 → ADBKeyboard（广播输入，快）；
      // 拟人开 → 切回普通中文输入法（候选条才存在，拼音路径才能用）。
      let ime = null;
      if (typeof args.human === 'boolean') {
        const { adb, serial } = await pick(args.serial);
        ime = effective ? await D.imeEnsureNormal(adb, serial) : await D.imeSet(adb, serial, D.ADB_IME_ID);
      }
      const lines = [
        `拟人化：${state.human === null ? '未决定（按默认）' : state.human ? '开' : '关'} → 本次生效 ${effective ? '开' : '关'}`,
        `会话键 ${key}`,
        `权限探测 ${perm.level ?? '未知'}（来源 ${perm.source}）`,
      ];
      if (ime) {
        lines.push(effective
          ? `输入法已切回普通中文输入法${ime.ok ? (ime.id ? `（${ime.id}${ime.changed ? '' : '，本来就在'}）` : '，本来就在') : `失败：${ime.err}`}`
          : `输入法已切到 ADBKeyboard${ime.ok ? '' : `，失败：${ime.err}`}（中文走广播输入，快；拟人开时自动切回）`);
      }
      if (decision.text) lines.push(decision.text);
      return { ok: true, text: lines.join('\n'), data: { sessionKey: key, state, permission: perm, effective, ime } };
    },
  }));

  // ── 息屏托管（屏幕看起来是灭的，但系统必须醒着）──────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_headless',
    description: '把手机托管成"息屏"状态：屏幕看起来灭了（亮度 0），但系统保持清醒——可截屏、可读屏、可点可滑，不需要 PIN，也不影响本机前台。默认 mode=dim；screenoff 是真断电（截图会黑、会停在锁屏，仅在明确要求时用）。action=off 原样还原进入前的亮度/自动亮度/休眠超时/插电常亮设置。',
    parameters: {
      action: { ...S, enum: ['on', 'off', 'status'], description: 'on 进入托管；off 还原；status 只看当前状态', required: true },
      mode: { ...S, enum: ['dim', 'screenoff'], description: 'dim（默认，推荐）：背光 0 但屏幕仍工作；screenoff：真 KEYCODE_SLEEP' },
      serial: { ...S, description: '设备序列号' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const adb = await adbPath();
      const resolved = await A.resolveSerial(adb, args.serial || undefined, { primarySerial: settings.primarySerial });
      const serial = resolved.serial;
      const action = String(args.action ?? 'status');

      if (action === 'off') {
        const r = await D.headlessOff(adb, serial);
        provisioned.delete(serial);
        const text = r.ok
          ? `已还原：亮度 ${r.current.brightness}（自动 ${r.current.mode}）、休眠 ${r.current.timeout}ms、插电常亮 ${r.current.stayon}`
          : `已执行还原，但读回与基线不一致：亮度 ${r.current?.brightness} 自动 ${r.current?.mode}（基线 ${JSON.stringify(r.saved)}）`;
        return { ok: r.ok, text: withAsk(text, m.decision), data: { serial, action, restored: r.ok, saved: r.saved, current: r.current, human: m.effective } };
      }

      if (action === 'status') {
        const st = await D.headlessStatus(adb, serial);
        const lines = [
          `屏幕托管：${st.dim ? '开启（亮度 0）' : '未开启'}`,
          `系统 ${st.awake ? '醒着' : '已休眠'}  screenOn=${st.screenOn}  locked=${st.locked}`,
          `当前亮度 ${st.current.brightness}（自动 ${st.current.mode}）、休眠超时 ${st.current.timeout}ms、插电常亮 ${st.current.stayon}`,
          st.saved ? `设备侧保存的基线：${JSON.stringify(st.saved)}` : '设备侧没有基线（没进过托管，或已被还原）',
        ];
        return { ok: true, text: withAsk(lines.join('\n'), m.decision), data: { serial, action, status: st, human: m.effective } };
      }

      const mode = args.mode === 'screenoff' ? 'screenoff' : 'dim';
      const r = await D.headlessOn(adb, serial, { mode });
      if (r.ok) provisioned.add(serial);
      const lines = [
        r.ok ? `已进入 ${mode} 托管` : `托管未达预期（读回不自洽），请用 action=status 复核`,
        `亮度 ${r.verify.current.brightness}、系统 ${r.verify.awake ? '醒着' : '休眠'}、screenOn=${r.verify.screenOn}、locked=${r.verify.locked}`,
        `基线已存设备侧 ${D.HEADLESS_FILE}：亮度 ${r.saved.brightness}、自动 ${r.saved.autoBrightness}、休眠 ${r.saved.timeout}ms、插电常亮 ${r.saved.stayon}`,
        mode === 'dim'
          ? 'dim：屏幕仍在工作（只是背光 0），截图/读屏/点击/滑动都正常；不碰锁屏，不需要 PIN。'
          : 'screenoff：屏幕真的断电 → 截图可能是黑的、会停在锁屏（要 PIN）、没有 wakelock 时内核仍可能挂起。用完记得 action=off 并唤醒。',
      ];
      return { ok: r.ok, text: withAsk(lines.join('\n'), m.decision), data: { serial, action, mode, saved: r.saved, verify: r.verify, human: m.effective } };
    },
  }));

  // ── 自检 ────────────────────────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_diag',
    description: '插件自检：adb 路径与版本、设备列表、宿主可用服务（attachments/permissionPresets 等）、权限探测结果与依据、本会话拟人化状态。排查"工具没反应"时先跑它。',
    parameters: {
      serial: { ...S, description: '设备序列号（可选，用来顺带看一次设备状态）' },
      probeSession: { ...B, description: 'true = 列出 exec.agent.session 上有哪些可用字段（只列名字，不打印值）' },
      probePerm: { ...B, description: 'true = 只读探测本会话当前权限 preset 从哪读（header / current / permissionState）' },
      cleanup: { ...B, description: 'true = 收尾：删掉手机 /data/local/tmp/dsh-* 与本机临时截图' },
      probeServices: { ...B, description: 'true = 列出宿主各服务对象上有哪些方法/属性（只列名字），用来找当前会话权限能从哪里读' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const adb = await adbPath();
      const ver = await A.run(adb, ['version'], { timeoutMs: 10000 });
      const devices = await A.listDevices(adb);
      const services = {};
      for (const name of ['attachments', 'sessionController', 'permissionPresets', 'agents', 'sandbox', 'filesystem', 'webServer']) {
        try {
          const svc = ctx?.get?.(name);
          services[name] = Boolean(svc);
        } catch {
          services[name] = false;
        }
      }
      // 权限探测（只读）：找到'本会话当前 preset'到底从哪读。
      let permProbe = null;
      if (args.probePerm === true) {
        permProbe = {};
        const sess = exec?.agent?.session;
        const agent = exec?.agent;
        try { permProbe.header = safe(sess?.header); } catch (e) { permProbe.header = String(e?.message ?? e); }
        let svc = null;
        try { svc = ctx?.get?.('permissionPresets'); } catch { svc = null; }
        if (svc) {
          const tries = [
            ['current(agent)', () => svc.current(agent)],
            ['current(session)', () => svc.current(sess)],
            ['permissionState(agent)', () => svc.permissionState(agent)],
            ['permissionState(session)', () => svc.permissionState(sess)],
          ];
          for (const [label, fn] of tries) {
            try { permProbe[label] = safe(await fn()); }
            catch (e) { permProbe[label] = `ERR ${String(e?.message ?? e).slice(0, 120)}`; }
          }
        }
      }

      let sessionKeys = null;
      if (args.probeSession === true) {
        const objs = { execAgentSession: exec?.agent?.session, exec: exec };
        sessionKeys = {};
        for (const [k, v] of Object.entries(objs)) {
          try {
            sessionKeys[k] = v && typeof v === 'object' ? Object.keys(v).slice(0, 40) : typeof v;
          } catch (e) {
            sessionKeys[k] = `读取失败：${e?.message ?? e}`;
          }
        }
      }
      let servicesApi = null;
      if (args.probeServices === true) {
        servicesApi = {};
        for (const name of ['permissionPresets', 'sessionController', 'sandbox', 'agents', 'session']) {
          try {
            const svc = ctx?.get?.(name);
            if (!svc) { servicesApi[name] = 'absent'; continue; }
            const own = Object.getOwnPropertyNames(svc).slice(0, 40);
            const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(svc) ?? {}).slice(0, 40);
            let catalog = null;
            if (name === 'permissionPresets' && typeof svc.catalog === 'function') {
              try {
                const c = svc.catalog();
                catalog = {
                  keys: Object.keys(c ?? {}),
                  defaultPreset: c?.defaultPreset ?? null,
                  presets: Array.isArray(c?.presets) ? c.presets.map((x) => x?.id ?? x?.name ?? String(x)).slice(0, 10) : null,
                };
              } catch (e) { catalog = { err: String(e?.message ?? e) }; }
            }
            // 只读探测权限：permissionPresets 的 permissionState/current/resolve/derive/optionOf 里
            // 应该有一个能回答"本会话当前的 preset"。绝不调用 set/apply/pinInitialPermission（会改状态）。
            let permProbes = null;
            if (name === 'permissionPresets') {
              permProbes = {};
              const sid = exec?.agent?.session?.id ?? m.key;
              for (const fnName of ['permissionState', 'current', 'resolve', 'derive', 'optionOf']) {
                const fn = svc[fnName];
                if (typeof fn !== 'function') { permProbes[fnName] = 'absent'; continue; }
                const arity = fn.length;
                try {
                  const value = await fn.call(svc, sid);
                  permProbes[fnName] = { arity, value: safe(value) };
                } catch (e) {
                  permProbes[fnName] = { arity, err: String(e?.message ?? e).slice(0, 200) };
                }
              }
            }
            servicesApi[name] = { own, proto, catalog, ...(permProbes ? { probes: permProbes } : {}) };
          } catch (e) {
            servicesApi[name] = { err: String(e?.message ?? e) };
          }
        }
      }
      let cleaned = null;
      if (args.cleanup === true) {
        try {
          const picked = await pick(args.serial, { provision: false });
          cleaned = await D.cleanup(picked.adb, picked.serial);
        } catch (e) {
          cleaned = { ok: false, err: String(e?.message ?? e) };
        }
      }
      let state = null;
      if (args.serial) {
        try {
          const picked = await pick(args.serial, { provision: false });
          state = await D.deviceState(picked.adb, picked.serial);
        } catch (e) {
          state = { error: String(e?.message ?? e) };
        }
      }
      const lines = [
        `adb: ${adb}`,
        `版本: ${String(ver.stdout).split(/\r?\n/)[0] || '?'}`,
        `设备: ${devices.map((d) => `${d.serial}(${d.state})`).join(', ') || '无'}`,
        `服务: ${Object.entries(services).map(([k, v]) => `${k}=${v ? '有' : '无'}`).join(' ')}`,
        `权限: ${m.perm.level ?? '未知'}（来源 ${m.perm.source}）→ isFull=${m.perm.isFull}`,
        `会话: ${m.key}  拟人化=${m.state.human === null ? '未决定' : m.state.human ? '开' : '关'}  生效=${m.effective}`,
        sessionKeys ? `会话字段: ${JSON.stringify(sessionKeys)}` : '',
        servicesApi ? `服务能力: ${JSON.stringify(servicesApi)}` : '',
        permProbe ? `权限探测: ${JSON.stringify(permProbe)}` : '',
        cleaned ? `清理: ${cleaned.ok ? `已删 ${cleaned.removed.length} 项` : `失败 ${cleaned.err}`}` : '',
        state ? `设备状态: ${state.error ?? `${state.topActivity || '?'} ${state.locked ? 'LOCKED' : '已亮屏'}`}` : '',
      ].filter(Boolean);
      return { ok: true, text: lines.join('\n'), data: { adb, devices, services, permission: m.perm, session: { key: m.key, state: m.state }, sessionKeys, servicesApi, permProbe, cleaned, state } };
    },
  }));

  // ── 录屏（一次覆盖整段交互） ─────────────────────────────────────────────
  tools.push(defineToolCompat({
    name: 'phone_record',
    description: '录一段屏幕（screenrecord）。比连拍截图便宜、也比连拍更能看清"弹窗什么时候冒出来"。device 熄屏/锁屏时会录成空文件，此时 ok=false。',
    parameters: {
      serial: { ...S, description: '设备序列号' },
      seconds: { ...ZERO, description: '录多久（秒，默认 8，范围 1–180）' },
      size: { ...S, description: '分辨率，默认 1280x720（screenrecord --size 格式）' },
      bitRate: { ...ZERO, description: '码率 bps，默认 6000000' },
      saveTo: { ...S, description: '可选：把 mp4 另存到这个本机绝对路径（默认留在系统临时目录）' },
    },
    output,
    async execute(args, exec) {
      const m = modeOf(exec);
      const { adb, serial } = await pick(args.serial, { provision: false });
      const st = await D.deviceState(adb, serial);
      if (st.locked) {
        return {
          ok: false,
          text: withAsk(`没有录：设备现在是锁屏/熄屏状态，screenrecord 只会录出几 KB 的黑屏。先唤醒（phone_key wakeup / 用户解锁）再录。`, m.decision),
          data: { serial, locked: true, topActivity: st.topActivity },
        };
      }
      const r = await D.recordScreen(adb, serial, { seconds: args.seconds, size: args.size, bitRate: args.bitRate });
      if (!r.ok) return { ok: false, text: `没有录成：${r.err}（${r.ms}ms）`, data: { serial, ...r } };
      let savedPath = null;
      let saveErr = null;
      if (typeof args.saveTo === 'string' && args.saveTo.trim()) {
        try {
          fs.writeFileSync(args.saveTo.trim(), fs.readFileSync(r.path));
          savedPath = args.saveTo.trim();
        } catch (e) {
          saveErr = String(e?.message ?? e);
        }
      }
      const mb = (r.outBytes / 1024 / 1024).toFixed(2);
      const head = `已录 ${r.seconds}s（${r.size}，${(r.bitRate / 1000).toFixed(0)}kbps）→ 本机 ${savedPath ?? r.path}（${mb}MB），设备文件 ${r.bytes}B，整轮 ${r.ms}ms`;
      const tail = saveErr ? `\n⚠️ 另存失败：${saveErr}` : '';
      return {
        ok: true,
        text: withAsk(`${head}${tail}\n用 ffprobe/ffmpeg 看帧，或直接本地播放核对。`, m.decision),
        data: { serial, path: savedPath ?? r.path, bytes: r.outBytes, seconds: r.seconds, ms: r.ms },
      };
    },
  }));

  return Object.assign(tools, { restoreAll, provisioned });
}