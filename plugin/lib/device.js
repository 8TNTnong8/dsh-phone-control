/**
 * device.js — 设备侧原语（只走 adb，不建窗口、不抢本机前台）。
 *
 * ⚠️ 这个文件只能整文件重写（write 工具）。**绝不要用 PowerShell 的
 *    `Get-Content -Raw | Set-Content` 去改它**：PS 5.1 按 ANSI 读 UTF-8，
 *    会把中文变成乱码、把引号转成全角，直接 `SyntaxError: Invalid or unexpected token`。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execOut, run, shell } from './adb.js';
import {
  choice,
  delayMs,
  offsetInBox,
  sleep,
  swipeSegments,
  typeChunks,
} from './human.js';
import { findNodes, parseUi, resolveClickTarget, summarizeUi } from './ui.js';
import { encode as pngEncode, rgbaToRgb, scale as pngScale, sizeOf as pngSize } from './png.js';
import { canon, findButtons, findLines, findLinesFuzzy, ocrImage, parseProgress, squash, unionBox } from './ocr.js';

const TEMP_DIR = path.join(os.tmpdir(), 'dsh-phone');
const DEV_TMP = '/data/local/tmp';
const created = new Set();

function tmpPath(tag) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const p = path.join(TEMP_DIR, `dsh-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
  created.add(p);
  return p;
}

/** 单引号安全包裹，给设备端 sh 用。 */
function shQuote(s) {
  const str = String(s);
  return "'" + str.split("'").join("'\\''") + "'";
}

/** 中文字符判定（中文输入在 `input text` 上会丢字，必须提前拒绝）。 */
export function hasCjk(text) {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(String(text ?? ''));
}

/** 把 PNG 落到本机临时目录（截图另存、排查用）。 */
export function saveTempPng(buf, tag = 'shot') {
  const p = tmpPath(tag);
  fs.writeFileSync(p, buf);
  return p;
}

/** 截图 → PNG Buffer。优先 `exec-out screencap -p`，坏图则退回设备内文件 + cat。 */

/**
 * 帧尺寸与旋转。
 *
 * **点按和截图用的是"当前旋转后的帧"，不是 `wm size` 给的自然尺寸。**
 * 竖屏时两者相同（1080x2400），横屏时帧是 2400x1080 —— 用自然尺寸算出来的坐标
 * 会全部落在画面外，而 `input tap` 对越界坐标不报错。这就是"点一小时全落空、
 * 工具还每次都说已点"的根因。
 */
const FRAME_TTL_MS = 1500;
const frameCache = new Map();

export async function frameInfo(adb, serial, opts = {}) {
  const key = `${adb}|${serial}`;
  const hit = frameCache.get(key);
  if (opts.noCache !== true && hit && Date.now() - hit.at < FRAME_TTL_MS) return { ...hit.value, cached: true };
  const t0 = Date.now();
  // 自然尺寸 + 两条 dumpsys 旋转字段（仅作兜底）
  const r = await shell(
    adb,
    serial,
    'wm size; dumpsys display | grep -m1 mCurrentOrientation; dumpsys window | grep -m1 mCurRotation',
    { timeoutMs: 12000 },
  );
  const text = String(r.stdout || '');
  const over = /Override size:\s*(\d+)x(\d+)/.exec(text);
  const phys = /Physical size:\s*(\d+)x(\d+)/.exec(text);
  const w = Number((over ?? phys)?.[1]);
  const h = Number((over ?? phys)?.[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { ok: false, err: `读不到屏幕尺寸：${text.slice(0, 120)}`, ms: Date.now() - t0 };
  }
  // ⚠️ 帧尺寸只信**实测**（裸帧头）。dumpsys 的旋转字段在 MIUI 上两头都会骗人：
  //    - 竖屏时 `mCurRotation` 报 1（照它算会把帧当成 2400x1080，合法竖屏坐标全被判越界）；
  //    - B站全屏横屏播放时 `mCurrentOrientation` 仍报 0（照它算会把帧当成竖的，横屏坐标全被判越界）。
  //    唯一不会骗人的是"这一帧实际多宽多高"，所以直接量。
  let frameW = 0;
  let frameH = 0;
  let source = 'dumpsys';
  if (opts.noMeasure !== true) {
    const f = await rawFrame(adb, serial);
    if (f.ok) {
      frameW = f.width;
      frameH = f.height;
      source = 'measured';
    }
  }
  if (!frameW || !frameH) {
    const orientMatch = /mCurrentOrientation=(\d)/.exec(text);
    const rotMatch = /mCurRotation=(\d)/.exec(text);
    let rotation = orientMatch ? Number(orientMatch[1]) : (rotMatch ? Number(rotMatch[1]) : 0);
    if (h >= w && rotation % 2 === 1) rotation -= 1;
    if (h < w && rotation % 2 === 0) rotation += 1;
    frameW = rotation % 2 === 1 ? h : w;
    frameH = rotation % 2 === 1 ? w : h;
  }
  // 只区分"竖/横"（0/1）：180° 与 0° 在 adb 层无法区分，且 physical 空间本来只支持 0/2 换算。
  const rotation = frameW > frameH ? 1 : 0;
  const value = {
    ok: true,
    natural: `${w}x${h}`,
    naturalW: w,
    naturalH: h,
    frame: `${frameW}x${frameH}`,
    frameW,
    frameH,
    rotation,
    hasOverride: Boolean(over),
    source,
    ms: Date.now() - t0,
  };
  frameCache.set(key, { at: Date.now(), value });
  return value;
}

/** 坐标必须落在当前帧内 —— 落在外只可能是用错了坐标空间，这时宁可报错也别静默点空。 */
export function checkPoint(fi, x, y) {
  if (!fi?.ok) return { ok: false, err: '读不到帧尺寸，拒绝盲点' };
  const px = Math.round(Number(x));
  const py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { ok: false, err: '坐标不是数字' };
  if (px < 0 || py < 0 || px >= fi.frameW || py >= fi.frameH) {
    return {
      ok: false,
      err: `坐标 (${px},${py}) 超出当前画面 ${fi.frame}（rotation ${fi.rotation}，自然 ${fi.natural}）。`
        + `横屏要按 ${fi.frameW}×${fi.frameH} 的空间给坐标；先 phone_shot 对着图再点。`,
    };
  }
  return { ok: true, x: px, y: py };
}

/**
 * 把坐标从另一种空间换算到帧空间（`screencap`/`input tap` 用的那个）。
 *
 * - `frame`（默认）：不动。
 * - `physical` / `auto`：`wm size` 给的是自然尺寸；竖屏时两者相同，旋转 180° 可以精确翻折。
 *   **旋转 90°/270° 时，物理→帧的翻折方向在 adb 层无法确定**（差一个镜像就点到完全相反的位置），
 *   所以直接报错要求改用帧空间，而不是猜一个镜像把你送进沟里。
 */
export function convertSpace(fi, x, y, space = 'frame') {
  const sp = String(space || 'frame').toLowerCase();
  if (sp === 'frame' || sp === 'input' || sp === 'inputspace') return checkPoint(fi, x, y);
  if (!fi?.ok) return { ok: false, err: '读不到帧尺寸，拒绝盲点' };
  const px = Math.round(Number(x));
  const py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { ok: false, err: '坐标不是数字' };

  const inFrame = px >= 0 && py >= 0 && px < fi.frameW && py < fi.frameH;
  const inNatural = px >= 0 && py >= 0 && px < fi.naturalW && py < fi.naturalH;
  if (sp === 'auto' && inFrame) return { ok: true, x: px, y: py, converted: false };

  if (fi.rotation === 0) return checkPoint(fi, px, py);
  if (fi.rotation === 2) {
    return checkPoint(fi, fi.frameW - 1 - px, fi.frameH - 1 - py);
  }
  return {
    ok: false,
    err: `rotation ${fi.rotation}（横屏）下不给物理坐标做映射：自然 ${fi.natural} → 帧 ${fi.frame} 的翻折方向在 adb 层无法确定，猜错就是整个画面镜像。`
      + `请直接用帧空间 ${fi.frame} 的坐标（phone_shot 报的「画面 WxH」就是它），或先 phone_shot 对着图取点。`,
    naturalInRange: inNatural,
  };
}

/** 粗指纹（抽样灰度）：用来判断"这一下到底有没有改画面"，比拉整张 PNG 便宜。 */
export async function frameSig(adb, serial, opts = {}) {
  const f = await rawFrame(adb, serial);
  if (!f.ok) return { ok: false, err: f.err };
  const step = Math.max(4, Number(opts.step ?? 16));
  const { width, height, data } = f;
  const sig = [];
  let lumSum = 0;
  let lumSq = 0;
  let count = 0;
  for (let y = 0; y + step < height; y += step) {
    for (let x = 0; x + step < width; x += step) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      sig.push(r, g, b);
      // 顺手算亮度统计（不额外抓帧）：空白/黑屏检测就靠它 —— 见 settleScreen 的 blank 判定
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      lumSum += lum;
      lumSq += lum * lum;
      count += 1;
    }
  }
  const mean = count ? lumSum / count : 0;
  const std = count ? Math.sqrt(Math.max(0, lumSq / count - mean * mean)) : 0;
  return {
    ok: true, sig, width, height, step, ms: f.ms,
    luma: { mean: Math.round(mean * 10) / 10, std: Math.round(std * 10) / 10 },
  };
}

/** 从一帧裸数据里（只）按区域算指纹：纯内存函数，不碰设备，方便单测。 */
export function sigOfRaw(raw, rect = null, step = 16) {
  if (!raw || !raw.ok || !raw.data) return { ok: false, err: raw?.err ?? '没有帧数据' };
  const st = Math.max(4, Number(step));
  const x0 = rect ? Math.max(0, Math.round(rect.x)) : 0;
  const y0 = rect ? Math.max(0, Math.round(rect.y)) : 0;
  const w = rect ? Math.min(Math.round(rect.w), raw.width - x0) : raw.width;
  const h = rect ? Math.min(Math.round(rect.h), raw.height - y0) : raw.height;
  if (w <= 0 || h <= 0) return { ok: false, err: '区域是空的' };
  const sig = [];
  for (let y = y0; y + st < y0 + h; y += st) {
    for (let x = x0; x + st < x0 + w; x += st) {
      const i = (y * raw.width + x) * 4;
      sig.push(raw.data[i], raw.data[i + 1], raw.data[i + 2]);
    }
  }
  return { ok: true, sig, width: w, height: h, step: st, rect: { x: x0, y: y0, w, h } };
}

/**
 * 熄屏黑屏的亮度阈值（实测 2026-12-01：这台机上**纯黑页也不是 mean≈0**——浏览器暗色
 * 底噪会把它顶到 mean 13.7 / std 19.9，所以"mean≤8 且 std≤6"永远不触发）。
 * 改成"整体很暗 + 亮像素占比极小"：正常页面大量亮像素（占比常 >10%），黑屏/空白页 <2%。
 */
export const BLANK_LUMA = 30;
export const BLANK_BRIGHT_FRACTION = 0.02;
export const BLANK_BRIGHT_LEVEL = 60;
export const BLANK_STD = 6;

/**
 * 屏幕是不是"基本全黑 / 空白"（dim 托管亮度 0 / 加载中 / 真黑屏）。
 * 纯函数，方便单测。为什么需要：`settle` 会把"静止的黑屏"判成"已稳定"，
 * 于是首帧 10.6KB 全黑图照样被当真图 OCR（第 3 批 D5 的教训）。
 */
export function isBlankLuma(luma) {
  if (!luma || !Number.isFinite(luma.mean)) return false;
  if (luma.mean > BLANK_LUMA) return false;
  // 有 bright 就按"亮像素占比"判（新口径）；老调用方只给 mean/std 时退回 std 判据
  if (Number.isFinite(luma.bright)) return luma.bright <= BLANK_BRIGHT_FRACTION;
  return luma.std <= BLANK_STD;
}

/** RGB → HSV（h∈[0,1) 环形，s、v∈[0,1]）。 */
export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d + 6) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h /= 6;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

/**
 * 两个指纹的差距（0–255，越大越不同）；不可比时返回 null。
 *
 * 默认是**感知度量**（借自 dsh-video-storyboard 的镜头差异思路）：
 *   - 色相走**环形距离**（红↔紫只差一点，不是差满），并按两边饱和度加权——
 *     两边都接近灰色时色相没有意义，不该因为灰↔灰的色相抖动就算"画面变了"；
 *   - 饱和度差权重 0.30、明度差 0.15，避免整屏一暗就判成"全变"。
 * `{ mode: 'rgb' }` 保留旧的"平均通道差"，用于对照与回归。
 */
export function sigDistance(a, b, opts = {}) {
  if (!a?.ok || !b?.ok || a.sig.length !== b.sig.length || a.sig.length === 0) return null;
  const mode = String(opts.mode ?? 'hsv').toLowerCase();
  const cells = a.sig.length / 3;
  let sum = 0;
  for (let i = 0; i < a.sig.length; i += 3) {
    const r1 = a.sig[i];
    const g1 = a.sig[i + 1];
    const b1 = a.sig[i + 2];
    const r2 = b.sig[i];
    const g2 = b.sig[i + 1];
    const b2 = b.sig[i + 2];
    if (mode === 'rgb') {
      sum += ((Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2)) / 3) / 255;
      continue;
    }
    const A = rgbToHsv(r1, g1, b1);
    const B = rgbToHsv(r2, g2, b2);
    let dh = Math.abs(A.h - B.h);
    if (dh > 0.5) dh = 1 - dh; // 环形：0..0.5
    const ds = Math.abs(A.s - B.s);
    const dv = Math.abs(A.v - B.v);
    const sw = Math.min(A.s, B.s); // 两边都不饱和时色相不可信
    const d = Math.min(1, 0.55 * dh * 2 * sw + 0.3 * ds + 0.15 * dv);
    sum += d;
  }
  return (sum / cells) * 255;
}

/**
 * 等画面"不再变化"再截图（C 项）。
 *
 * 为什么需要：断言失败的常见原因不是点空了，而是**截图正好落在转场中间**
 * （实测设置页返回时首帧必失败）。固定 sleep 要么太短（照旧抓到中间帧）、
 * 要么太长（每次都白等）。
 *
 * 为什么必须有上限：Unity 画布（战斗演出、加载转圈）**永远不会静止**，
 * 无上限等就是挂死。所以这里最多花 maxMs，等不到就照样返回、并把
 * `settled:false` 与差值一起报上去——让调用方知道"这张图可能还在动"，
 * 而不是假装稳定。
 *
 * 代价：一帧 rawFrame ≈ 0.73–0.80s，所以默认**关闭**（opt-in `settle:true`）。
 * @returns {{ok:true, settled:boolean, delta:number|null, frames:number, ms:number, note?:string}}
 */
export async function settleScreen(adb, serial, opts = {}) {
  const quietMs = Number(opts.quietMs ?? 120);
  const maxMs = Number(opts.maxMs ?? 1600);
  const threshold = Number(opts.threshold ?? 2);
  const needText = opts.requireText ? String(opts.requireText) : '';
  const t0 = Date.now();
  const deltas = [];
  let prev = await frameSig(adb, serial);
  if (!prev.ok) return { ok: false, err: prev.err, ms: Date.now() - t0 };
  let frames = 1;
  let last = prev;
  let base = null;
  while (Date.now() - t0 + quietMs < maxMs) {
    await sleep(quietMs);
    const cur = await frameSig(adb, serial);
    frames += 1;
    if (!cur.ok) return { ok: false, err: cur.err, ms: Date.now() - t0 };
    const d = sigDistance(prev, cur);
    deltas.push(d === null ? null : Math.round(d * 100) / 100);
    last = cur;
    if (d !== null && d <= threshold) {
      base = { settled: true, delta: deltas[deltas.length - 1] };
      break;
    }
    prev = cur;
  }
  if (!base) {
    base = {
      settled: false,
      delta: deltas.length ? deltas[deltas.length - 1] : null,
      note: `画面一直在动（${maxMs}ms 内没稳定），按超时继续：这张图可能还在转场中`,
    };
  }
  const out = { ok: true, ...base, frames, deltas, luma: last.luma, blank: isBlankLuma(last.luma), ms: Date.now() - t0 };
  // 「静止的黑屏」不能被当成加载完成：单调亮度 + 低方差 = 画面根本没内容
  if (out.blank && !out.note) {
    out.note = `画面几乎全黑（亮度均值 ${out.luma?.mean}、方差 ${out.luma?.std}）：可能是息屏托管/加载中/真黑屏，别把这张图当成页面在跑`;
  }
  // requireText：等稳定之后再用 OCR 确认"该出现的东西出现了"（这次 OCR 只在显式要求时花）
  if (needText) {
    const shot = await ocrScreenshot(adb, serial, { crop: opts.crop, scale: opts.scale, lang: opts.lang });
    if (!shot.ok) {
      out.text = { ok: false, err: shot.err };
    } else {
      const hit = findLines(shot.lines, needText);
      out.text = { ok: true, found: hit.length > 0, match: hit[0]?.text ?? '', lineCount: shot.lines.length, ms: shot.ms };
      if (!hit.length && !opts.textOptional && !out.note) {
        out.note = `等稳定了，但画面上还没有「${needText}」（OCR ${shot.lines.length} 行）`;
      }
    }
  }
  return out;
}

export async function screenshotPng(adb, serial) {
  const t0 = Date.now();
  const direct = await execOut(adb, serial, ['screencap', '-p'], { timeoutMs: 20000 });
  if (direct.code === 0 && direct.stdout.length > 8 && direct.stdout[0] === 0x89 && direct.stdout[1] === 0x50) {
    return { ok: true, buf: direct.stdout, via: 'exec-out', ms: Date.now() - t0 };
  }

  const remote = `${DEV_TMP}/dsh-shot.png`;
  const shot = await shell(adb, serial, `screencap -p ${remote}`, { timeoutMs: 20000 });
  if (shot.code !== 0) {
    return { ok: false, via: 'device-file', ms: Date.now() - t0, err: `screencap 失败：${shot.stderr || shot.stdout}` };
  }
  const cat = await execOut(adb, serial, ['cat', remote], { timeoutMs: 20000 });
  await shell(adb, serial, `rm -f ${remote}`, { timeoutMs: 8000 });
  if (cat.code !== 0 || cat.stdout.length < 8 || cat.stdout[0] !== 0x89) {
    // 空截图/无 PNG 头 = 屏幕被系统屏蔽。实测（2026-11-30）：MIUI 的「分享密碼」二维码弹窗
    // 带 FLAG_SECURE，screencap 直接产出 0 字节、stderr 还是空的 —— 必须点名原因，
    // 否则调用方会误判成"点击没生效 / 弹窗没关"。
    const hinted = direct.stdout.length === 0 && cat.stdout.length === 0;
    return {
      ok: false,
      via: 'device-file',
      ms: Date.now() - t0,
      secure: hinted,
      err: hinted
        ? '截图是空的（0 字节）：当前页面被 FLAG_SECURE 保护（密码/银行/二维码/DRM 页），adb 截不到画面，OCR 与断言都不可用；改用无障碍树（phone_ui/phone_tap_text）或先退出这个页面'
        : `PNG 头校验失败（截图损坏，${cat.stdout.length} 字节）`,
    };
  }
  return { ok: true, buf: cat.stdout, via: 'device-file', ms: Date.now() - t0 };
}

/**
 * 裸帧（RGBA）：比解码 PNG 便宜得多，做帧间差分用。
 * screencap 裸帧头：width(4) height(4) format(4) [colorspace(4)]，之后是像素。
 */
export async function rawFrame(adb, serial) {
  const t0 = Date.now();
  const r = await execOut(adb, serial, ['screencap'], { timeoutMs: 20000 });
  const buf = r.stdout;
  if (r.code !== 0 || buf.length < 16) {
    return { ok: false, ms: Date.now() - t0, err: `裸帧失败：${r.stderr || `length=${buf.length}`}` };
  }
  const width = buf.readUInt32LE(0);
  const height = buf.readUInt32LE(4);
  if (width <= 0 || width > 20000 || height <= 0 || height > 20000) {
    return { ok: false, ms: Date.now() - t0, err: `裸帧头异常 ${width}x${height}` };
  }
  const need = width * height * 4;
  if (buf.length < need) {
    return { ok: false, ms: Date.now() - t0, err: `裸帧数据不足 ${buf.length} < ${need}` };
  }
  const header = buf.length - need >= 16 ? 16 : 12;
  const data = buf.subarray(buf.length - need);
  return { ok: true, width, height, header, data, ms: Date.now() - t0 };
}

/** 两帧在给定裁剪区的平均绝对差（0 = 完全冻结）。 */
export function motionScore(a, b, crop = null, step = 6) {
  if (!a?.data || !b?.data) return 0;
  const w = Math.min(a.width, b.width);
  const h = Math.min(a.height, b.height);
  const box = crop ?? { x1: 0, y1: 0, x2: w, y2: h };
  const x1 = Math.max(0, Math.min(w - 1, box.x1));
  const y1 = Math.max(0, Math.min(h - 1, box.y1));
  const x2 = Math.max(x1 + 1, Math.min(w, box.x2));
  const y2 = Math.max(y1 + 1, Math.min(h, box.y2));
  let sum = 0;
  let count = 0;
  for (let y = y1; y < y2; y += step) {
    for (let x = x1; x < x2; x += step) {
      const i = (y * w + x) * 4;
      sum += Math.abs(a.data[i] - b.data[i]);
      sum += Math.abs(a.data[i + 1] - b.data[i + 1]);
      sum += Math.abs(a.data[i + 2] - b.data[i + 2]);
      count += 3;
    }
  }
  return count === 0 ? 0 : sum / count;
}

/**
 * 前台 Activity（约 110ms，比 UI dump 便宜 30 倍）。
 *
 * ⚠️ 只用**不含引号、不含空格的** grep 词：这条链是 PS/Node → adb → 设备 sh，
 *    一旦命令里放 `grep -E "a|b"`，引号会在某一层被吃掉，`|` 就变成管道语法错。
 */
export async function topActivity(adb, serial) {
  const t0 = Date.now();
  const focus = await shell(adb, serial, 'dumpsys window | grep mCurrentFocus', { timeoutMs: 15000 });
  const focusLine = String(focus.stdout || '').trim();
  const m = /u0\s+([A-Za-z0-9_.$]+\/[A-Za-z0-9_.$]+)/.exec(focusLine);
  if (m && !/NotificationShade/.test(focusLine)) {
    return { ok: true, activity: m[1], raw: focusLine, via: 'focus', ms: Date.now() - t0 };
  }

  const top = await shell(adb, serial, 'dumpsys activity top | grep ACTIVITY', { timeoutMs: 20000 });
  const lines = String(top.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const hit = lines.map((line) => /ACTIVITY\s+([A-Za-z0-9_.$]+\/[A-Za-z0-9_.$]+)/.exec(line)).find(Boolean);
  return {
    ok: top.code === 0,
    activity: hit ? hit[1] : '',
    raw: lines[0] ?? focusLine,
    via: 'dumpsys-activity-top',
    ms: Date.now() - t0,
    err: hit || lines.length ? undefined : '既没有 mCurrentFocus 也没有 ACTIVITY 行',
  };
}

function num(text, re) {
  const m = re.exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

/** 一次抓全：前台、亮屏/锁屏、型号/版本、尺寸/density、电量/供电、display。 */
export async function deviceState(adb, serial) {
  const t0 = Date.now();
  const [power, window, top, wmSize, wmDensity, prop, battery, display] = await Promise.all([
    shell(adb, serial, 'dumpsys power | grep mWakefulness', { timeoutMs: 15000 }),
    shell(adb, serial, 'dumpsys window | grep mDreamingLockscreen', { timeoutMs: 15000 }),
    topActivity(adb, serial),
    shell(adb, serial, 'wm size', { timeoutMs: 10000 }),
    shell(adb, serial, 'wm density', { timeoutMs: 10000 }),
    shell(adb, serial, 'getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.sdk', { timeoutMs: 10000 }),
    shell(adb, serial, 'dumpsys battery', { timeoutMs: 10000 }),
    shell(adb, serial, 'dumpsys display | grep -c mDisplayId', { timeoutMs: 15000 }),
  ]);

  const powerText = String(power.stdout || '');
  const windowText = String(window.stdout || '');
  const wakefulness = /mWakefulness=(\w+)/.exec(powerText)?.[1] ?? '';
  const awake = wakefulness === 'Awake';
  const dreamMatch = /mDreamingLockscreen=(\w+)/.exec(windowText);
  const dreaming = dreamMatch ? dreamMatch[1] === 'true' : null;

  const sizeText = String(wmSize.stdout || '');
  const override = /Override size:\s*(\d+x\d+)/.exec(sizeText)?.[1] ?? '';
  const physical = /Physical size:\s*(\d+x\d+)/.exec(sizeText)?.[1] ?? '';
  const density = num(wmDensity.stdout, /Override density:\s*(\d+)/) ?? num(wmDensity.stdout, /Physical density:\s*(\d+)/);

  const propLines = String(prop.stdout || '').split(/\r?\n/);
  const batteryText = String(battery.stdout || '');
  const displayCount = Number.parseInt(String(display.stdout || '').trim(), 10);

  // ⚠️ size 报"能点的那个空间"（当前旋转后的帧），自然尺寸另存 naturalSize。
  //    帧尺寸一律走 frameInfo（实测裸帧头），dumpsys 的旋转字段只当兜底 —— 见 frameInfo 里的注释。
  const fi = await frameInfo(adb, serial);
  const rotation = fi.ok ? fi.rotation : 0;
  const naturalW = Number.parseInt(String(override || physical || '').split('x')[0], 10);
  const naturalH = Number.parseInt(String(override || physical || '').split('x')[1], 10);
  const frame = fi.ok ? fi.frame : (override || physical || '');

  return {
    ok: power.code === 0,
    model: propLines[0]?.trim() ?? '',
    android: propLines[1]?.trim() ?? '',
    sdk: propLines[2]?.trim() ?? '',
    size: frame,
    naturalSize: override || physical,
    rotation,
    frame,
    physicalSize: physical,
    hasOverride: Boolean(override),
    density,
    wakefulness,
    screenOn: awake ? true : dreamMatch ? false : null,
    dreaming,
    awake,
    // 熄屏、锁屏（含"亮屏但停在锁屏"）都算 locked —— 此时绝不能盲点
    locked: awake === false || dreaming === true,
    focus: top.activity,
    topActivity: top.activity,
    battery: num(batteryText, /level:\s*(\d+)/),
    acPowered: /AC powered:\s*true/.test(batteryText),
    usbPowered: /USB powered:\s*true/.test(batteryText),
    displayCount: Number.isFinite(displayCount) ? displayCount : null,
    ms: Date.now() - t0,
  };
}

/**
 * 纯判定：熄屏、锁屏（含"亮屏但停在锁屏"）都算 locked。
 * 单独抽出来是为了能单测，不用连设备。
 */
export function isLockedState(st) {
  if (!st) return false;
  return st.locked === true;
}

/**
 * 动作前置守卫：设备熄屏/锁屏时拒绝动手（验收要求"返回 LOCKED 而不盲点"）。
 * 返回 null = 可以动手；否则返回统一的拒绝结果。
 * opts.skipLockCheck=true 可跳过（只给"明知在锁屏也要按"的特殊场景用）。
 */
/**
 * 锁屏探测（轻量）：只问两件事——醒着吗、停在锁屏吗。一次 shell 就够。
 *
 * 为什么不直接用 deviceState：deviceState 打 8 条 dumpsys（≈0.9s），而每一次 tap/find 前
 * 都要过锁屏守卫；实测 tap 总耗时里有 1.3s 就是它。这里合并成一条命令 + 1.2s 缓存，
 * 守卫的代价从 ~0.9s 降到 ~0.35s（缓存命中时 <5ms）。
 */
const lockCache = new Map();
export async function lockProbe(adb, serial, opts = {}) {
  const ttl = Number(opts.ttlMs ?? 1200);
  const key = serial;
  const now = Date.now();
  const hit = lockCache.get(key);
  if (opts.fresh !== true && hit && now - hit.at <= ttl) return { ...hit.value, cached: true, ms: 0 };
  const r = await shell(
    adb,
    serial,
    "dumpsys power | grep -E 'mWakefulness='; dumpsys window | grep -E 'mDreamingLockscreen='",
    { timeoutMs: 12000 },
  );
  const out = String(r.stdout || '');
  const wakefulness = (/mWakefulness=(\w+)/.exec(out) || [])[1] ?? '';
  const dreamM = /mDreamingLockscreen=(\w+)/.exec(out);
  const dreaming = dreamM ? dreamM[1] === 'true' : null;
  const value = { ok: r.ok, awake: wakefulness === 'Awake', wakefulness, dreaming, ms: r.ms };
  lockCache.set(key, { at: now, value });
  return { ...value, cached: false };
}

export async function lockGate(adb, serial, opts = {}, action = '操作') {
  if (opts.skipLockCheck === true) return null;
  const st = await lockProbe(adb, serial);
  const locked = st.awake === false || st.dreaming === true;
  if (!locked) return null;
  const why = st.awake === false ? '熄屏' : '停在锁屏';
  return {
    ok: false,
    locked: true,
    reason: 'LOCKED',
    ms: st.ms,
    text: `LOCKED：设备${why}。${action} 已取消——先解锁/唤醒再操作；我不猜密码，也不在锁屏上盲点。`,
    state: { awake: st.awake, wakefulness: st.wakefulness, dreaming: st.dreaming },
  };
}

/**
 * 无障碍树的短时缓存（E 项）。
 *
 * 实测（设置页，连做 5 次）：`uiautomator dump` 往返 **2.5–3.2s**，同一静止页面
 * 5 次 XML **逐字节一致（34116B，哈希唯一）**；而 `frameSig` 的抖动只有
 * 0.00–0.05（HSV），真实界面变化动辄 >5 —— 所以"画面几乎没变"可以当作
 * "这棵树还能用"的判据，阈值取 1.5 很安全。
 *
 * 代价：miss 时要多拍一次 rawFrame（~0.75s）用于存指纹；hit 时只付 0.75s
 * 就省掉 2.6s 的 dump。因此**只有会被连读的工具才开缓存**（phone_find /
 * phone_tap_text 的兜底路径），`phone_ui` 默认不缓存，免得单次调用反而变慢。
 */
const uiDumpCache = new Map();
const UI_REUSE_MAX_DELTA = 1.5;

/** 清掉某台设备的树缓存（动作之后想强制重读时用）。 */
export function clearUiCache(serial) {
  if (serial) uiDumpCache.delete(String(serial));
  else uiDumpCache.clear();
}

/**
 * 画布包名记忆：Unity / WebView 类界面第一次确认"树里没细节点"之后，10 分钟内
 * 不再为它白付一次 2.6s 的 dump（这是 `phone_enter` 把 a11y 提到第一段的代价控制）。
 *
 * 为什么需要：`phone_find{mode:auto}` 靠 `decideMode` 判定，但 `phone_enter` 是
 * "文字点击"，它不该为了判断而先 dump。所以策略是：**先试一次，失败就把这个包名记下来**，
 * 之后同一台设备的同一个包直接跳过 a11y。
 */
const canvasPkgs = new Map(); // `${serial}:${pkg}` → { at, signature }
const CANVAS_TTL_MS = 10 * 60 * 1000;

export function markCanvas(serial, pkg, signature = '') {
  if (!pkg) return;
  canvasPkgs.set(`${String(serial)}:${pkg}`, { at: Date.now(), signature: String(signature) });
}

export function isCanvas(serial, pkg) {
  if (!pkg) return false;
  const rec = canvasPkgs.get(`${String(serial)}:${pkg}`);
  if (!rec) return false;
  if (Date.now() - rec.at > CANVAS_TTL_MS) {
    canvasPkgs.delete(`${String(serial)}:${pkg}`);
    return false;
  }
  return true;
}

export function canvasCacheClear() {
  canvasPkgs.clear();
}

/** 从一个 dump 的节点里取包名（根节点不一定有，扫到第一个非空即可）。 */
export function pkgOfNodes(nodes = []) {
  for (const n of nodes) {
    const p = String(n?.pkg ?? '');
    if (p) return p;
  }
  return '';
}

/** 无障碍树 → 解析后的节点数组。 */
export async function uiDump(adb, serial, opts = {}) {
  const t0 = Date.now();
  const remote = `${DEV_TMP}/dsh-ui.xml`;
  const cacheOn = opts.cache === true;
  const ttlMs = Number(opts.ttlMs ?? 20000);

  // 缓存命中判定：同设备 + 未过期 + 画面几乎没变
  if (cacheOn && opts.fresh !== true) {
    const c = uiDumpCache.get(String(serial));
    if (c && Date.now() - c.at < ttlMs && c.sig?.ok) {
      const tHit = Date.now();
      const sig = await frameSig(adb, serial);
      const delta = sig.ok ? sigDistance(c.sig, sig) : null;
      if (delta !== null && delta <= UI_REUSE_MAX_DELTA) {
        return {
          ...c.dump,
          ms: Date.now() - t0,
          reused: true,
          cacheAgeMs: Date.now() - c.at,
          cacheDelta: Math.round(delta * 100) / 100,
          cacheHitMs: Date.now() - tHit,
        };
      }
    }
  }

  // uiautomator 的 idle 等待在"页面一直在动"的场合会 timeout：
  //   ERROR: could not get idle state.   → exit 1、文件不生成
  // B站搜索结果页/播放页这种带骨架屏、自动播放预览的页面必中（实测连续 3 次全失败）。
  // 解法：先用普通 dump 重试 3 次（页面常常会自己静下来），再退 --compressed 试 2 次，
  //      全失败就明确返回 not-idle + 怎么绕的建议，而不是笼统的"空树"。
  const attempts = [];
  const plan = [
    { compressed: false }, { compressed: false, gapMs: 900 }, { compressed: false, gapMs: 1800 },
    { compressed: true, gapMs: 600 }, { compressed: true, gapMs: 1500 },
  ];
  let lastErr = '';
  for (const step of plan) {
    if (step.gapMs) await sleep(step.gapMs);
    const flag = step.compressed ? '--compressed' : '';
    const cmd = `uiautomator dump ${flag} ${remote}`.replace(/\s+/g, ' ').trim();
    const dump = await shell(adb, serial, cmd, { timeoutMs: 40000 });
    const stderr = String(dump.stderr || '').trim();
    if (dump.code !== 0) {
      lastErr = stderr || `exit ${dump.code}`;
      attempts.push({ compressed: step.compressed, code: dump.code, err: lastErr.slice(0, 120) });
      continue;
    }
    const cat = await shell(adb, serial, `cat ${remote}`, { timeoutMs: 20000 });
    await shell(adb, serial, `rm -f ${remote}`, { timeoutMs: 8000 });
    const xml = String(cat.stdout || '');
    if (!xml.includes('<hierarchy')) {
      lastErr = 'dump 里没有 <hierarchy>';
      attempts.push({ compressed: step.compressed, code: 0, err: lastErr });
      continue;
    }
    const nodes = parseUi(xml);
    const out = {
      ok: true,
      nodes,
      xml,
      ms: Date.now() - t0,
      attempts: attempts.length + 1,
      compressed: step.compressed,
    };
    if (cacheOn) {
      // 存指纹要花一次 rawFrame（~0.75s）：只对开了缓存的调用方付这笔钱
      const sig = await frameSig(adb, serial);
      if (sig.ok) uiDumpCache.set(String(serial), { at: Date.now(), sig, dump: out });
    }
    return out;
  }

  const notIdle = /could not get idle state/i.test(lastErr);
  return {
    ok: false,
    nodes: [],
    ms: Date.now() - t0,
    attempts,
    reason: notIdle ? 'not-idle' : 'dump-failed',
    err: notIdle
      ? `页面一直在动，uiautomator 等不到空闲（could not get idle state；试了 ${attempts.length} 次）。先让页面静下来再读：暂停播放、按 BACK 回上一页，或直接 phone_shot 看画面。`
      : `uiautomator dump 失败：${lastErr || '未知错误'}`,
  };
}

/** 直接点坐标（拟人化时在坐标附近做小幅抖动）。 */
export async function tapPoint(adb, serial, x, y, opts = {}) {
  const t0 = Date.now();
  const gate = await lockGate(adb, serial, opts, '点按');
  if (gate) return gate;

  // 先校验坐标空间：越界只可能是把自然尺寸当成了帧尺寸（横屏），宁可报错也不静默点空
  // 取帧信息要一次裸帧（≈0.7s）。调用方已经量过画面尺寸时（比如 typeChinese 刚截过图），
  // 用 opts.frameW/frameH 传进来就能省掉这一趟。
  const fi = Number.isFinite(opts.frameW) && Number.isFinite(opts.frameH)
    ? {
      ok: true, cached: true,
      frameW: opts.frameW, frameH: opts.frameH,
      naturalW: opts.naturalW ?? opts.frameW, naturalH: opts.naturalH ?? opts.frameH,
      frame: `${opts.frameW}x${opts.frameH}`,
      natural: `${opts.naturalW ?? opts.frameW}x${opts.naturalH ?? opts.frameH}`,
      rotation: Number.isFinite(opts.rotation) ? opts.rotation : 0,
    }
    : await frameInfo(adb, serial);
  const space = String(opts.space ?? 'frame').toLowerCase();
  const chk = convertSpace(fi, x, y, space);
  if (!chk.ok) {
    return {
      ok: false, x, y, spaceUsed: space, ms: Date.now() - t0, err: chk.err,
      frame: fi?.frame ?? null, rotation: fi?.rotation ?? null, changed: null,
    };
  }

  let px = chk.x;
  let py = chk.y;
  if (opts.human) {
    const jitter = Number(opts.jitterPx ?? 6);
    const next = opts.next ?? Math.random;
    px += Math.round(next() * 2 * jitter - jitter);
    py += Math.round(next() * 2 * jitter - jitter);
    px = Math.min(Math.max(px, 0), fi.frameW - 1);
    py = Math.min(Math.max(py, 0), fi.frameH - 1);
  }

  // verify：前后各取一张"抽样指纹" + 前台 Activity，判断这一下到底有没有效果
  let before = null;
  let topBefore = '';
  if (opts.verify === true) {
    before = await frameSig(adb, serial);
    topBefore = (await topActivity(adb, serial)).activity ?? '';
  }

  // D4：键盘遮挡 —— 目标落在输入法覆盖区时，这一下会被键盘吞掉（实测落进 y=1480 的
  // 「開始答題」被键盘吃掉，看起来像"按钮没反应"）。默认不查（多一次 dump），显式开才查。
  // autoHideKeyboard：查到被遮挡就先按 BACK 把键盘收起来（keyboard 有焦点时 BACK 只收键盘），
  // 然后把"已收键盘、布局会变"这件事如实报出去——坐标点不能瞎猜位移，交给调用方重新定位。
  if (opts.avoidKeyboard === true) {
    const ks = await inputState(adb, serial, { cache: true });
    if (ks.ok && ks.keyboard?.shown && Number.isFinite(ks.keyboard.top) && py >= ks.keyboard.top) {
      if (opts.autoHideKeyboard !== false) {
        const hid = await hideKeyboard(adb, serial);
        return {
          ok: false, x: px, y: py, spaceUsed: space, frame: fi.frame, rotation: fi.rotation,
          changed: null, hitVerified: false, keyboard: ks.keyboard, keyboardHidden: hid.ok, ms: Date.now() - t0,
          code: 'keyboard-hidden',
          err: hid.ok
            ? `目标 y=${py} 原来被键盘盖住（键盘从 y=${ks.keyboard.top} 开始）；已按 BACK 收起键盘，但**收起后布局会整体下移**，这一下没点——重新定位后再点。`
            : `目标 y=${py} 被键盘盖住，尝试收键盘失败（${hid.err}）`,
          hint: '用 phone_tap{text|id} 或重新 phone_find 一次，让插件在原地重算坐标',
        };
      }
      return {
        ok: false, x: px, y: py, spaceUsed: space, frame: fi.frame, rotation: fi.rotation,
        changed: null, hitVerified: false, keyboard: ks.keyboard, ms: Date.now() - t0,
        err: `目标 y=${py} 在输入法覆盖区里（键盘从 y=${ks.keyboard.top} 开始）：这一下会被键盘吞掉，先收键盘（phone_key back）或把目标滚到键盘上方。`,
        hint: 'phone_key{key:"back"} 收键盘后重试',
      };
    }
  }

  const r = await shell(adb, serial, `input tap ${px} ${py}`, { timeoutMs: 15000 });

  let changed = null;
  let topAfter = '';
  let delta = null;
  if (opts.verify === true) {
    await sleep(Number(opts.verifyDelayMs ?? 450));
    const after = await frameSig(adb, serial);
    delta = sigDistance(before, after);
    topAfter = (await topActivity(adb, serial)).activity ?? '';
    const activityChanged = Boolean(topAfter && topBefore && topAfter !== topBefore);
    changed = activityChanged || (delta !== null && delta >= Number(opts.verifyThreshold ?? 0.8));
  }

  return {
    ok: r.code === 0,
    x: px,
    y: py,
    spaceUsed: space,
    frame: fi.frame,
    rotation: fi.rotation,
    changed,
    hitVerified: changed,
    delta,
    topBefore,
    topAfter,
    ms: Date.now() - t0,
    err: r.code === 0 ? undefined : String(r.stderr).slice(0, 200),
  };
}

function pickNode(nodes, node) {
  if (!node) return null;
  return node.clickable ? node : (resolveClickTarget(nodes, node) ?? node);
}

/** 按文字/描述/id 找节点 → 上溯可点击祖先 → 框内偏移点下去。 */
export async function tapByQuery(adb, serial, query = {}, opts = {}) {
  const t0 = Date.now();
  // 画布类界面跳过：这一步是给 `phone_enter` 用的，避免在 Unity 页白付一次 2.6s dump
  if (opts.skipCanvas === true) {
    const top = await topActivity(adb, serial).catch(() => null);
    const pkg = String(top?.pkg ?? String(top?.activity ?? '').split('/')[0] ?? '');
    if (pkg && isCanvas(serial, pkg)) {
      return {
        ok: false,
        ms: Date.now() - t0,
        skipped: 'canvas',
        pkg,
        err: `「${pkg}」是画布类界面（Unity/WebView）：无障碍树里没有细粒度节点，已记录，10 分钟内不再为它读 dump`,
      };
    }
  }
  const dump = await uiDump(adb, serial, { cache: true });
  if (!dump.ok) return { ok: false, ms: Date.now() - t0, err: dump.err };
  const hits = findNodes(dump.nodes, {
    text: query.text,
    desc: query.desc,
    id: query.id,
    contains: query.contains !== false,
    clickableOnly: false,
  });
  if (hits.length === 0) {
    // 没命中 + 树很薄 → 这页多半是画布，记下来，下次不再白读。
    // 但 **0 节点不算**：转场/掉帧也会 dump 出空树，记下来会把普通 App 误标成画布，
    // 之后 10 分钟所有 a11y 直接跳过（2026-12-02 真机踩到过）。
    const pkg = pkgOfNodes(dump.nodes);
    const textNodes = dump.nodes.filter((n) => String(n.text ?? '').trim()).length;
    const thin = dump.nodes.length > 0 && (dump.nodes.length <= 12 || textNodes <= 3);
    if (pkg && thin) markCanvas(serial, pkg, `${dump.nodes.length}节点/${textNodes}有字`);
    const note = thin ? `\n提示：这页的树只有 ${dump.nodes.length} 个节点（有字的 ${textNodes} 个），像画布类界面——改用 OCR 路径（phone_find）更靠谱` : '';
    return { ok: false, ms: Date.now() - t0, err: '没有匹配的节点', hint: summarizeUi(dump.nodes, 10) + note, thin, pkg };
  }
  const index = Number.isFinite(query.index) ? query.index : 0;
  const node = hits[Math.min(index, hits.length - 1)];
  const target = pickNode(dump.nodes, node);
  if (!target) return { ok: false, ms: Date.now() - t0, err: '节点没有可点的祖先', hint: summarizeUi(hits.slice(0, 5)) };
  const next = opts.next ?? Math.random;
  const pt = offsetInBox({ x1: target.x1, y1: target.y1, x2: target.x2, y2: target.y2 }, opts.human === true, Number(opts.jitterPx ?? 6), next);
  if (opts.human) await sleep(delayMs(next, { minMs: 60, maxMs: 220 }));
  const tap = await tapPoint(adb, serial, pt.x, pt.y);
  return {
    ok: tap.ok,
    x: tap.x,
    y: tap.y,
    ms: Date.now() - t0,
    target: {
      index: dump.nodes.indexOf(target),
      cls: target.cls,
      text: target.text,
      desc: target.desc,
      bounds: [target.x1, target.y1, target.x2, target.y2],
      clickable: target.clickable,
    },
  };
}

const DIRECTIONS = {
  up: { dx: 0, dy: -1 },
  down: { dx: 0, dy: 1 },
  left: { dx: -1, dy: 0 },
  right: { dx: 1, dy: 0 },
};

/** 滑动：给方向/距离或直接给起止点；拟人化时走 3–5 段曲线 + 变速。 */
export async function swipe(adb, serial, screen, opts = {}) {
  const t0 = Date.now();
  const gate = await lockGate(adb, serial, opts, '滑动');
  if (gate) return gate;
  // 默认值必须落在"当前旋转后的帧"里，否则横屏时起止点全在画面外
  const fi = await frameInfo(adb, serial);
  const frame = String(screen ?? '').includes('x') ? String(screen) : (fi.ok ? fi.frame : '1080x2400');
  const [sw, sh] = frame.split('x').map(Number);
  const width = sw || 1080;
  const height = sh || 2400;
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);
  const distance = Number(opts.distance ?? Math.round(Math.min(width, height) * 0.55));
  const dir = DIRECTIONS[String(opts.direction ?? 'up').toLowerCase()];
  let from;
  let to;
  if (Number.isFinite(opts.fromX) && Number.isFinite(opts.fromY) && Number.isFinite(opts.toX) && Number.isFinite(opts.toY)) {
    from = { x: Math.round(opts.fromX), y: Math.round(opts.fromY) };
    to = { x: Math.round(opts.toX), y: Math.round(opts.toY) };
  } else if (dir) {
    const half = Math.round(distance / 2);
    from = { x: cx - dir.dx * half, y: cy - dir.dy * half };
    to = { x: cx + dir.dx * half, y: cy + dir.dy * half };
  } else {
    from = { x: cx, y: Math.round(height * 0.7) };
    to = { x: cx, y: Math.round(height * 0.3) };
  }
  const chkFrom = checkPoint(fi, from.x, from.y);
  const chkTo = checkPoint(fi, to.x, to.y);
  if (!chkFrom.ok || !chkTo.ok) {
    return {
      ok: false,
      ms: Date.now() - t0,
      from,
      to,
      err: chkFrom.ok ? chkTo.err : chkFrom.err,
      frame: fi?.frame ?? null,
      rotation: fi?.rotation ?? null,
    };
  }
  from = { x: chkFrom.x, y: chkFrom.y };
  to = { x: chkTo.x, y: chkTo.y };

  const durationMs = Number(opts.durationMs ?? 300);
  // ⚠️ swipeSegments 返回 { segments, path }（对象，不是数组）。
  //    这里曾经直接 `for (const p of segments)` → "segments is not iterable"，
  //    于是所有滑动（含机器模式）都会抛错；而且每段时长要用计划里的 p.ms（拟人化时各段不等），
  //    不能拿 durationMs/段数 平均掉。
  const plan = swipeSegments(opts.human === true, {
    fromX: from.x,
    fromY: from.y,
    toX: to.x,
    toY: to.y,
    durationMs,
  }, Math.random);
  const segs = plan.segments;

  let last = { x: from.x, y: from.y };
  for (const p of segs) {
    const segDuration = Math.max(40, Math.round(p.ms));
    await shell(adb, serial, `input swipe ${last.x} ${last.y} ${p.x2} ${p.y2} ${segDuration}`, { timeoutMs: 15000 });
    last = { x: p.x2, y: p.y2 };
  }
  return {
    ok: true,
    from,
    to,
    segments: segs.length,
    bend: plan.path.length > 2,
    frame: fi.frame,
    rotation: fi.rotation,
    ms: Date.now() - t0,
  };
}

const KEY_ALIASES = {
  home: 'KEYCODE_HOME',
  back: 'KEYCODE_BACK',
  enter: 'KEYCODE_ENTER',
  tab: 'KEYCODE_TAB',
  del: 'KEYCODE_DEL',
  delete: 'KEYCODE_DEL',
  app_switch: 'KEYCODE_APP_SWITCH',
  recents: 'KEYCODE_APP_SWITCH',
  power: 'KEYCODE_POWER',
  wakeup: 'KEYCODE_WAKEUP',
  sleep: 'KEYCODE_SLEEP',
  volume_up: 'KEYCODE_VOLUME_UP',
  volume_down: 'KEYCODE_VOLUME_DOWN',
  mute: 'KEYCODE_VOLUME_MUTE',
  up: 'KEYCODE_DPAD_UP',
  down: 'KEYCODE_DPAD_DOWN',
  left: 'KEYCODE_DPAD_LEFT',
  right: 'KEYCODE_DPAD_RIGHT',
  ok: 'KEYCODE_DPAD_CENTER',
  center: 'KEYCODE_DPAD_CENTER',
  menu: 'KEYCODE_MENU',
  escape: 'KEYCODE_ESCAPE',
};

/** 归一化按键名 → KEYCODE_*（认不出来返回 null）。 */
export function normalizeKey(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  if (/^KEYCODE_[A-Z0-9_]+$/i.test(raw)) return raw.toUpperCase();
  const lower = raw.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^\d+$/.test(raw)) return `KEYCODE_${raw}`;
  if (/^[a-z]$/i.test(raw)) return `KEYCODE_${raw.toUpperCase()}`;
  return null;
}

/** 按键。 */
export async function key(adb, serial, name, opts = {}) {
  const t0 = Date.now();
  // 唤醒/休眠/电源键本身就是解锁路径，锁屏时允许；其余按键锁屏时一律拒绝
  const wakey = ['KEYCODE_WAKEUP', 'KEYCODE_SLEEP', 'KEYCODE_POWER'].includes(normalizeKey(name));
  const gate = wakey ? null : await lockGate(adb, serial, opts, '按键');
  if (gate) return gate;
  const keycode = normalizeKey(name);
  if (!keycode) {
    return {
      ok: false,
      keycode: '',
      ms: 0,
      err: `认不出按键 "${name}"（可用：home/back/enter/tab/del/app_switch/power/wakeup/sleep/volume_up/volume_down/up/down/left/right/ok，或 KEYCODE_xxx）`,
    };
  }
  if (opts.human) await sleep(delayMs(opts.next ?? Math.random, { minMs: 50, maxMs: 200 }));
  const r = await shell(adb, serial, `input keyevent ${keycode}`, { timeoutMs: 15000 });
  return { ok: r.code === 0, keycode, ms: Date.now() - t0, err: r.code === 0 ? undefined : String(r.stderr).slice(0, 200) };
}

/**
 * 输入文本。**中文必然失败**（`input text` 只认 ASCII；而且这台机的默认输入法是讯飞，
 * 字母会被当成拼音合成吞掉，只有数字能落）。所以这里直接拒绝并给替代方案。
 */
export async function typeText(adb, serial, text, opts = {}) {
  const t0 = Date.now();
  const value = String(text ?? '');
  if (hasCjk(value)) {
    return {
      ok: false,
      reason: 'cjk-unsupported',
      ms: Date.now() - t0,
      err: '中文无法用 adb 输入：`input text` 只接受 ASCII，中文要靠输入法候选，shell 层调不到。',
      alternatives: [
        '改用深链直达：am start -a android.intent.action.VIEW -d "<app>://search?keyword=<关键词>"（B站：bilibili://search?keyword=minecraft）',
        '用英文/拼音关键词搜索（字母也可能被输入法吞，只有数字最稳）',
        '把关键词直接编进 URL 或命令里打开，绕开输入框',
      ],
    };
  }
  if (!value) return { ok: false, reason: 'empty', ms: 0, err: '没有要输入的内容' };

  const gate = await lockGate(adb, serial, opts, '输入');
  if (gate) return gate;
  const chunks = typeChunks(value, opts.human === true, opts.next ?? Math.random);
  let last = null;
  for (const chunk of chunks) {
    if (opts.human) await sleep(delayMs(opts.next ?? Math.random, { minMs: 80, maxMs: 260 }));
    last = await shell(adb, serial, `input text ${shQuote(chunk.replace(/ /g, '%s'))}`, { timeoutMs: 15000 });
    if (last.code !== 0) break;
  }
  const code = last?.code ?? 0;
  return {
    ok: code === 0,
    ms: Date.now() - t0,
    sent: value,
    chunks: chunks.length,
    err: code === 0 ? undefined : String(last?.stderr || last?.stdout || '').slice(0, 200),
    note: '若输入框里只剩数字、字母消失，是输入法把字母当拼音吃了 —— 换深链',
  };
}

/** 启动应用：`包名` → monkey LAUNCHER；`包名/Activity` → am start -n。 */
/** 启动/深链之后读前台：App 起得慢，立刻读经常还是 Launcher —— 轮询到离开桌面为止。 */
async function topAfterLaunch(adb, serial, opts = {}) {
  const maxMs = opts.maxMs ?? 2500;
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < maxMs) {
    last = await topActivity(adb, serial);
    const a = String(last?.activity || '');
    if (a && !/^com\.miui\.home\//.test(a) && !/NotificationShade/.test(a)) return last;
    await sleep(250);
  }
  return last ?? { ok: false, activity: '', ms: Date.now() - t0 };
}

export async function openApp(adb, serial, target, opts = {}) {
  const t0 = Date.now();
  const gate = await lockGate(adb, serial, opts, '启动应用');
  if (gate) return gate;
  const value = String(target ?? '').trim();
  if (!value) return { ok: false, ms: 0, err: '要给包名（或 包名/Activity）' };
  // ⚠️ 纯包名不能交给 monkey 乱撞：没有 LAUNCHER 入口的包（实测 com.v2ray.ang）
  //    会被别的应用接走（拉起小米商店）。先用 cmd package resolve-activity 解析真实入口。
  let component = value.includes('/') ? value : '';
  let resolveOut = '';
  if (!component) {
    const rr = await shell(adb, serial, `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${shQuote(value)}`, { timeoutMs: 15000 });
    resolveOut = String(rr.stdout || '').trim();
    const lines = resolveOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1] ?? '';
    if (/^[\w.]+\/[\w.$]+$/.test(last)) component = last;
    if (!component) {
      return {
        ok: false,
        ms: Date.now() - t0,
        err: `找不到 ${value} 的启动入口（resolve-activity：${last || '空'}）。`
          + '请给 pkg/.Activity（例如 com.v2ray.ang/.ui.MainActivity），或确认这个应用有桌面入口。',
        out: resolveOut.slice(0, 300),
      };
    }
  }
  const cmd = `am start -n ${shQuote(component)}`;
  const r = await shell(adb, serial, cmd, { timeoutMs: 30000 });
  if (opts.human) await sleep(delayMs(opts.next ?? Math.random, { minMs: 250, maxMs: 700 }));
  // D6：`am start` 一返回就查前台是不可信的 —— 实测 1–2s 内会读到系统页/应用详情页
  //（报 com.miui.appmanager/ApplicationsDetailsActivity，1.2s 后才是 com.android.settings）。
  // 这里轮询最多 pollMs，记录中途出现过的 Activity，取"连续两次一致"的那个。
  const pollMs = Number(opts.pollMs ?? 4000);
  const tPoll = Date.now();
  const seen = [];
  let stable = '';
  let prev = '';
  while (Date.now() - tPoll < pollMs) {
    const a = String((await topActivity(adb, serial)).activity || '');
    if (a) {
      if (seen[seen.length - 1] !== a) seen.push(a);
      if (a === prev) {
        stable = a;
        if (!/^com\.miui\.home\//.test(a) && !/NotificationShade/.test(a)) break;
      }
      prev = a;
    }
    await sleep(150);
  }
  const top = { activity: stable || prev || '' };
  const out = String(r.stdout || '');
  const bad = /No activities found|Error type|monkey aborted|does not exist/i.test(out);
  return {
    ok: r.code === 0 && !bad,
    ms: Date.now() - t0,
    component,
    topActivity: top.activity,
    // 中途出现过的前台（排查"拉起别的应用"用）：最后一个之外都算 transient
    transient: seen.slice(0, -1),
    seen,
    out: out.trim().slice(0, 300),
    err: r.code !== 0 || bad ? (String(r.stderr || out).trim().slice(0, 300) || `exit ${r.code}`) : undefined,
  };
}

/** 深链：必须是带 scheme 的 URI（中文输入不可用时的标准替代路径）。 */
export async function deeplink(adb, serial, uri, opts = {}) {
  const t0 = Date.now();
  const gate = await lockGate(adb, serial, opts, '深链');
  if (gate) return gate;
  const value = String(uri ?? '').trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return { ok: false, ms: 0, err: '要一条带 scheme 的 URI，例如 bilibili://search?keyword=minecraft' };
  }
  const r = await shell(adb, serial, `am start -a android.intent.action.VIEW -d ${shQuote(value)}`, { timeoutMs: 30000 });
  if (opts.human) await sleep(delayMs(opts.next ?? Math.random, { minMs: 250, maxMs: 800 }));
  const top = await topAfterLaunch(adb, serial, { human: opts.human });
  return {
    ok: r.code === 0 && !/Error|does not exist/i.test(String(r.stdout || '')),
    ms: Date.now() - t0,
    topActivity: top.activity,
    out: String(r.stdout || '').trim().slice(0, 300),
    err: r.code === 0 ? undefined : String(r.stderr).slice(0, 300),
  };
}

/** 等条件成立：activity 走 350ms 轮询（便宜）；text/desc 需抓 UI 树（约 1–3s 一轮）。 */
export async function waitFor(adb, serial, opts = {}) {
  const t0 = Date.now();
  const timeoutMs = Number(opts.timeoutMs ?? 8000);
  const wantActivity = opts.activity ? String(opts.activity) : '';
  const wantText = opts.text ? String(opts.text) : '';
  const wantDesc = opts.desc ? String(opts.desc) : '';
  // D7：只给 ms 也要能用（"先等一下再动手"是最常见的需求，以前会被当成缺参数拒绝）。
  if (!wantActivity && !wantText && !wantDesc) {
    if (opts.ms === undefined || opts.ms === null) {
      return { ok: false, ms: 0, err: '要至少给 ms / activity / text / desc 之一' };
    }
    const waited = clampInt(opts.ms, 0, 10000);
    await sleep(waited);
    const top = await topAfterLaunch(adb, serial, { human: opts.human, maxMs: 1200 });
    return { ok: true, mode: 'sleep', waitedMs: waited, topActivity: top.activity, ms: Date.now() - t0 };
  }
  let last = '';
  const useFast = Boolean(wantActivity) && !wantText && !wantDesc;
  let pattern = null;
  if (useFast) {
    try {
      pattern = new RegExp(wantActivity, 'i');
    } catch {
      pattern = null;
    }
  }
  while (Date.now() - t0 < timeoutMs) {
    if (useFast) {
      const top = await topActivity(adb, serial);
      last = top.activity;
      if (top.activity && (top.activity.includes(wantActivity) || (pattern && pattern.test(top.activity)))) {
        return { ok: true, matched: `activity=${top.activity}`, topActivity: top.activity, ms: Date.now() - t0 };
      }
      await sleep(350);
    } else {
      const dump = await uiDump(adb, serial, { cache: true });
      if (dump.ok) {
        const textHit = wantText ? dump.nodes.find((n) => (n.text || '').includes(wantText)) : null;
        const descHit = wantDesc ? dump.nodes.find((n) => (n.desc || '').includes(wantDesc)) : null;
        const hit = textHit ?? descHit;
        if (hit) {
          const top = await topAfterLaunch(adb, serial, { human: opts.human, maxMs: 1200 });
          return {
            ok: true,
            matched: textHit ? `text="${textHit.text.slice(0, 40)}"` : `desc="${descHit.desc.slice(0, 60)}"`,
            topActivity: top.activity,
            ms: Date.now() - t0,
          };
        }
        last = `${dump.nodes.length} 节点，没看到目标文字`;
      } else {
        last = dump.err ?? 'dump 失败';
      }
      await sleep(900);
    }
  }
  const top = await topAfterLaunch(adb, serial, { human: opts.human, maxMs: 1200 });
  return {
    ok: false,
    ms: Date.now() - t0,
    last: last || top.activity,
    topActivity: top.activity,
    err: `超时 ${timeoutMs}ms 没等到 ${wantActivity || wantText || wantDesc}`,
  };
}

/** 两帧差分判断画面是否在动（"视频真的在播"的唯一可用判据：B站不注册 MediaSession）。 */
export async function motionProbe(adb, serial, opts = {}) {
  const t0 = Date.now();
  const gapMs = Number(opts.gapMs ?? 1200);
  const threshold = Number(opts.threshold ?? 2.0);
  const first = await rawFrame(adb, serial);
  if (!first.ok) return { ok: false, ms: Date.now() - t0, err: first.err };
  await sleep(gapMs);
  const second = await rawFrame(adb, serial);
  if (!second.ok) return { ok: false, ms: Date.now() - t0, err: second.err };
  const w = first.width;
  const h = first.height;
  const crop = opts.crop ?? {
    x1: Math.round(w * 0.05),
    y1: Math.round(h * 0.04),
    x2: Math.round(w * 0.95),
    y2: Math.round(h * 0.27),
  };
  const score = motionScore(first, second, crop);
  return {
    ok: score >= threshold,
    score,
    threshold,
    w,
    h,
    crop,
    ms: Date.now() - t0,
    note: score >= threshold ? '画面在动（在播放/在滚屏）' : `画面几乎冻结（${score.toFixed(2)} < ${threshold}：暂停或静态页）`,
  };
}

/** 唤醒屏幕（不尝试解锁：锁屏密码不该由工具猜）。 */
export async function wake(adb, serial) {
  const r = await key(adb, serial, 'wakeup');
  await sleep(600);
  return r;
}

/** 清理：设备侧 dsh-* 临时文件 + 本机临时 png。 */
export async function cleanup(adb, serial) {
  const removed = [];
  // ⚠️ 绝对不能删 `${HEADLESS_FILE}`：它是显示基线的唯一凭据。
  // 删了而屏幕还在 dim，下一次托管会把`brightness=0`当成原始值记下来，之后就永远回不到 672。
  const rm = await shell(adb, serial, `for f in ${DEV_TMP}/dsh-*; do case "$f" in *dsh-headless.json) ;; *) rm -f "$f" ;; esac; done`, { timeoutMs: 10000 });
  if (rm.code === 0) removed.push(`${DEV_TMP}/dsh-*（保留 dsh-headless.json）`);
  for (const p of [...created]) {
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed.push(p);
      }
      created.delete(p);
    } catch {
      /* 单个删不掉不要紧 */
    }
  }
  return { ok: true, removed };
}

// ── 息屏托管（headless：让屏幕看起来是灭的，但系统必须醒着）──────────────────
//
// 两种模式：
//   dim      —— 屏幕仍在工作，但亮度 0 + 插电常亮 + 关自动亮度 + 把休眠超时拉满。
//                看起来熄灭，实际可截屏、可点、可滑动、不用 PIN，最稳。默认用这个。
//   screenoff —— 真发 KEYCODE_SLEEP + `dumpsys deviceidle disable`。
//                屏幕真的断电，但注意：screencap 可能是黑的、会停在锁屏（要 PIN）、
//                没有 wakelock 时内核仍可能挂起。只有用户明确要求才用。
//
// 两种模式动手前都把原始显示/电源设置写进设备侧 JSON，`headlessOff` 原样还原。

export const HEADLESS_FILE = `${DEV_TMP}/dsh-headless.json`;

/** 读当前显示/电源基线（亮度、自动亮度、休眠超时、插电常亮）。 */
/**
 * 等画面静下来（连续两帧的平均差 < threshold 且持续 quietMs）。
 * 用途：截图前等动画结束、点击前等过渡动画走完。
 */
export async function waitIdle(adb, serial, opts = {}) {
  const t0 = Date.now();
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs ?? 8000));
  const quietMs = Math.max(0, Number(opts.quietMs ?? 600));
  const gapMs = Math.max(60, Number(opts.gapMs ?? 250));
  const threshold = Number(opts.threshold ?? 0.6);
  const crop = opts.crop ?? null;
  let prev = null;
  let quietSince = 0;
  let lastScore = null;
  let frames = 0;
  while (Date.now() - t0 < timeoutMs) {
    const cur = await rawFrame(adb, serial);
    if (!cur.ok) return { ok: false, err: cur.err, ms: Date.now() - t0, frames };
    frames += 1;
    if (prev) {
      lastScore = motionScore(prev, cur, crop);
      if (lastScore < threshold) {
        if (!quietSince) quietSince = Date.now();
        if (Date.now() - quietSince >= quietMs) {
          return { ok: true, idle: true, score: Number(lastScore.toFixed(2)), frames, ms: Date.now() - t0 };
        }
      } else {
        quietSince = 0;
      }
    } else {
      quietSince = Date.now();
    }
    prev = cur;
    await sleep(gapMs);
  }
  return {
    ok: true,
    idle: false,
    score: lastScore === null ? null : Number(lastScore.toFixed(2)),
    frames,
    ms: Date.now() - t0,
    err: `画面一直在动（${timeoutMs}ms 内没等到 ${quietMs}ms 静止，最后一次差分 ${lastScore === null ? '?' : lastScore.toFixed(2)}）`,
  };
}

/**
 * 对一张**已有的 PNG 缓冲**做 OCR（不再重复截图，避免"图与文字来自两次不同的画面"）。
 * `crop`/`scale` 只用于把识别框换回原图坐标：lines 里的 x/y 是截图像素（帧空间）坐标。
 */
export async function ocrPng(buf, opts = {}) {
  const t0 = Date.now();
  const lang = opts.lang ?? 'zh-Hans';
  const crop = opts.crop ?? null;
  const scale = Number(opts.scale ?? 1) || 1;
  const offX = crop ? Math.max(0, Math.round(Number(crop.x ?? 0))) : 0;
  const offY = crop ? Math.max(0, Math.round(Number(crop.y ?? 0))) : 0;
  const tmp = path.join(os.tmpdir(), `dsh-phone-ocrbuf-${Date.now()}.png`);
  try {
    fs.writeFileSync(tmp, buf);
  } catch (e) {
    return { ok: false, err: `写临时图失败：${e.message}`, ms: Date.now() - t0 };
  }
  const ocr = await ocrImage(tmp, { lang, timeoutMs: opts.timeoutMs ?? 20000 });
  try {
    fs.unlinkSync(tmp);
  } catch { /* 删不掉无所谓 */ }
  if (!ocr.ok) return { ok: false, err: ocr.err, ms: Date.now() - t0 };
  const lines = (ocr.lines ?? []).map((l) => ({
    text: l.text,
    textFlat: squash(l.text),
    x: Math.round(offX + l.x / scale),
    y: Math.round(offY + l.y / scale),
    w: Math.round(l.w / scale),
    h: Math.round(l.h / scale),
  }));
  return { ok: true, lang: ocr.lang, lines, lineCount: lines.length, ocrMs: ocr.ms, ms: Date.now() - t0 };
}

/**
 * 截图（快路径）：裸帧拉回 → 主机裁块/缩放 → 编码 PNG。实测 1.81s → 0.86s（整屏），
 * 1 张 940×1080 的块端到端 2.75s → 1.62s（少 41%）。
 *
 * 为什么不是设备端裁：`screencap` 没有 "只截一块" 的选项；设备端把整屏压 PNG 才是
 * 慢的地方（3.55MB PNG 要 1.8s），裸帧 10.4MB 反而 0.77s 就传完了。
 *
 * 参数：crop={x,y,w,h}（帧坐标，越界夹紧）、scale（<1 用盒式平均）、fast:false 回退旧路径。
 * 返回 `{ok, buf, width, height, srcWidth, srcHeight, crop, scale, via, rawMs, encodeMs, ms}`。
 * 裸帧失败（含 FLAG_SECURE 的 0 字节页）会**自动回退** PNG 路径，好让调用方拿到
 * 那句"被 FLAG_SECURE 保护"的明确错误，而不是一句看不懂的裸帧错误。
 */
export async function capturePng(adb, serial, opts = {}) {
  const t0 = Date.now();
  const withSize = (png) => {
    if (!png.ok) return png;
    return { ...png, width: png.width ?? pngSize(png.buf)?.width ?? 0, height: png.height ?? pngSize(png.buf)?.height ?? 0 };
  };
  if (opts.fast === false) return withSize(await screenshotPng(adb, serial));

  const raw = await rawFrame(adb, serial);
  if (!raw.ok) {
    const png = await screenshotPng(adb, serial);
    if (!png.ok) return { ...png, via: 'raw-failed', rawErr: raw.err, ms: Date.now() - t0 };
    return { ...withSize(png), via: 'png-fallback', rawErr: raw.err };
  }

  const crop = opts.crop && Number.isFinite(opts.crop.w ?? opts.crop.width) ? opts.crop : null;
  const scale = Number(opts.scale ?? 1) || 1;
  let img = rgbaToRgb({ width: raw.width, height: raw.height, data: raw.data }, crop);
  if (scale !== 1) img = pngScale(img, scale);
  const t1 = Date.now();
  const buf = pngEncode(img);
  return {
    ok: true,
    buf,
    width: img.width,
    height: img.height,
    srcWidth: raw.width,
    srcHeight: raw.height,
    crop,
    scale,
    via: 'raw',
    rawMs: raw.ms,
    encodeMs: Date.now() - t1,
    ms: Date.now() - t0,
  };
}

/**
 * 截图 + 可选裁剪/缩放 + OCR。返回的 `lines` 坐标已经**还原到截图像素（帧）空间**，
 * 所以可以直接当 phone_tap 的坐标用。
 */
export async function ocrScreenshot(adb, serial, opts = {}) {
  const t0 = Date.now();
  const shot = await capturePng(adb, serial, { crop: opts.crop, scale: opts.scale, fast: opts.fast });
  if (!shot.ok) return { ok: false, err: shot.err, ms: Date.now() - t0, secure: shot.secure };
  const buf = shot.buf;
  const width = shot.width;
  const height = shot.height;
  const srcSize = { width: shot.srcWidth, height: shot.srcHeight };
  const crop = shot.crop ?? null;
  const scale = Number(shot.scale ?? 1) || 1;
  const tmp = path.join(os.tmpdir(), `dsh-phone-ocr-${Date.now()}.png`);
  fs.writeFileSync(tmp, buf);
  const ocr = await ocrImage(tmp, { lang: opts.lang ?? 'zh-Hans', timeoutMs: opts.timeoutMs ?? 20000 });
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* 临时文件删不掉无所谓 */
  }
  if (!ocr.ok) return { ok: false, err: ocr.err, ms: Date.now() - t0, shotMs: shot.ms };

  const offX = crop ? Math.max(0, Math.round(Number(crop.x ?? 0))) : 0;
  const offY = crop ? Math.max(0, Math.round(Number(crop.y ?? 0))) : 0;
  const lines = (ocr.lines ?? []).map((l) => ({
    text: l.text,
    textFlat: squash(l.text),
    x: Math.round(offX + l.x / scale),
    y: Math.round(offY + l.y / scale),
    w: Math.round(l.w / scale),
    h: Math.round(l.h / scale),
  }));
  return {
    ok: true,
    buf,
    width,
    height,
    srcWidth: srcSize.width,
    srcHeight: srcSize.height,
    crop,
    scale,
    lang: ocr.lang,
    lines,
    lineCount: lines.length,
    shotMs: shot.ms,
    ocrMs: ocr.ms,
    ms: Date.now() - t0,
    via: shot.via,
  };
}

/** 在屏幕上找一段文字的位置（OCR）。找到后给中心点，`tap:true` 直接点。 */
export async function findText(adb, serial, opts = {}) {
  const t0 = Date.now();
  const text = String(opts.text ?? '').trim();
  const pickButton = opts.pick === 'button';
  if (!text && !pickButton) return { ok: false, err: '要给 text（或 pick:"button" 找弹窗按钮）', ms: Date.now() - t0 };
  const frame = await frameInfo(adb, serial);
  // region：只在屏幕的一块区域里找字。同名文字在别的行/别的页眉出现时，
  // 限定区域比"猜哪个更对"可靠得多（游戏里的任务面板、右下角按钮都属于这类）。
  const region = opts.region && Number.isFinite(opts.region.w) ? opts.region : null;
  // 小区域自动放大：游戏美术字在 1:1 全屏下基本读不出，但短边 <544 时放大到 544
  // 反而更准（宿主对 <544×544 按该面积计费，放大不多花 token）。实测同一个"彩奈準備的"
  // 全屏 OCR 读不出、裁块放大后立刻读出——所以这条自动生效，不需要调用方记着。
  let scale = Number(opts.scale ?? 1) || 1;
  if (region && !(Math.abs(scale - 1) > 1e-6)) {
    const shortSide = Math.min(region.w, region.h);
    if (shortSide > 0 && shortSide < 544) scale = Math.min(2, 544 / shortSide);
  }
  const res = await ocrScreenshot(adb, serial, { lang: opts.lang, timeoutMs: opts.timeoutMs, crop: region, scale });
  if (!res.ok) return { ok: false, err: `OCR 失败：${res.err}`, ms: Date.now() - t0 };
  const picker = opts.fuzzy ? findLinesFuzzy : findLines;
  // 「整行就是它」优先于「包含它」：否则找「設定」会命中「啟動設定」「系統設定項目」，
  // 实测就点到页面底部那一行去了。只有当没有任何整行相等时才退回包含匹配。
  const needleCanon = canon(text);
  const exactLines = text ? res.lines.filter((l) => canon(l.text) === needleCanon) : [];
  let hits = text ? (exactLines.length ? exactLines : picker(res.lines, text)) : [];
  let buttonSource = pickButton ? 'ocr' : null;
  let skippedA11y = null;
    let a11yCache = null;
  if (pickButton) {
    // "找按钮"：不管有没有给 text，先把整屏的按钮候选筛出来，再按 buttonText 过滤
    let buttons = findButtons(res.lines);
    if (buttons.length === 0) {
      // OCR 认不出按钮时（实测 MIUI 的"完成"是浅底白字大按钮，WinRT OCR 直接漏读），
      // 退回无障碍树：普通 App 有节点，Unity 画布没有 —— 这正是"游戏里更差"的根源。
      const rot = frame.ok ? frame.rotation : null;
      if (rot !== null && rot % 2 !== 0) {
        skippedA11y = '横屏（rotation 1/3）时无障碍 bounds 是自然坐标，和帧坐标不同轴，不做 a11y 兜底';
      } else {
        const ui = await uiDump(adb, serial, { cache: true }).catch(() => ({ ok: false, nodes: [] }));
        if (ui.reused) a11yCache = { ageMs: ui.cacheAgeMs, delta: ui.cacheDelta };
        const asLines = (ui.nodes ?? [])
          .filter((n) => (n.text || n.desc) && n.w > 2 && n.h > 2)
          .map((n) => ({ text: n.text || n.desc, x: n.x1, y: n.y1, w: n.w, h: n.h, clickable: n.clickable }));
        buttons = findButtons(asLines);
        if (buttons.length) buttonSource = 'a11y';
      }
    }
    const want = text ? canonicalButtonFilter(buttons, text, picker) : buttons;
    if (want.length === 0) {
      const seen = buttons.map((b) => `${b.word}@(${b.cx},${b.cy})`).join(' | ');
      return {
        ok: false,
        err: text
          ? `屏幕上没有「${text}」这个按钮。屏上认到的按钮：${seen || '（没有）'}${skippedA11y ? `（${skippedA11y}）` : ''}`
          : `屏幕上没认出任何按钮（OCR ${res.lineCount} 行${skippedA11y ? `；${skippedA11y}` : '，无障碍树也是空'}）`,
        buttons,
        lineCount: res.lineCount,
        buttonSource,
        ms: Date.now() - t0,
      };
    }
    hits = [want[0]];
  }
  if (hits.length === 0) {
    const sample = res.lines.slice(0, 8).map((l) => l.text).join(' | ');
    return {
      ok: false,
      err: `屏幕上没找到「${text}」（OCR 读到 ${res.lineCount} 行）。样例：${sample || '（空）'}`,
      lineCount: res.lineCount,
      ms: Date.now() - t0,
    };
  }
  // 为什么不用 unionBox(hits)：模糊匹配会把"月流量消耗"和"電量消耗"都算命中，
  // 并集的中心落在两行中间 —— 点下去点到的是空白或相邻行。实测 10 个靶子里这种并集
  // 会让 70–112px 的中心误差变成"点到别的行"。所以按"最像的那一行"定位，
  // 并集只作为 boxUnion 供排查用。
  const rank = (l) => {
    const canonLine = canon(l.text);
    const canonNeedle = canon(text);
    const exact = canonLine === canonNeedle ? 0 : 1;
    const dist = Math.abs(canonLine.length - canonNeedle.length);
    // 同名多处时优先**最靠上**那一处（阅读顺序），而不是"面积最小的那个"——
    // 实测「設定」在页面底部还有一个同名项，按面积挑会点到下面那个。
    return exact * 10000 + dist * 10 + Math.round(l.y / 100);
  };
  const sorted = hits.slice().sort((a, b) => rank(a) - rank(b) || a.y - b.y);
  const wantIdx = Number.isFinite(opts.index) ? Math.trunc(opts.index) : 0;
  const best = sorted[Math.max(0, Math.min(sorted.length - 1, wantIdx))];
  const ambiguous = hits.length > 1;
  const box = { x: best.x, y: best.y, w: best.w, h: best.h, cx: best.x + (best.w >> 1), cy: best.y + (best.h >> 1) };
  const boxUnion = unionBox(hits);
  const prog = hits.map((l) => parseProgress(l.text)).find(Boolean) ?? null;
  const out = {
    ok: true,
    text: pickButton ? String(hits[0].word ?? text) : text,
    pick: pickButton ? 'button' : 'text',
    buttonSource,
    a11yCache,
    button: pickButton ? { word: hits[0].word, kind: hits[0].kind, cx: hits[0].cx, cy: hits[0].cy, text: hits[0].text } : null,
    matches: hits.map((l) => ({ text: l.text, x: l.x, y: l.y, w: l.w, h: l.h, word: l.word, kind: l.kind })).slice(0, 6),
    matchCount: hits.length,
    progress: prog,
    box,
    boxUnion,
    ambiguous,
    candidates: hits.length,
    region: region ? { x: region.x, y: region.y, w: region.w, h: region.h } : null,
    exact: exactLines.length > 0,
    x: box.cx,
    y: box.cy,
    frame: frame.ok ? frame.frame : res.srcWidth ? `${res.srcWidth}x${res.srcHeight}` : null,
    rotation: frame.ok ? frame.rotation : null,
    ocrMs: res.ocrMs,
    ms: Date.now() - t0,
  };
  if (opts.tap === true) {
    const t = await tapPoint(adb, serial, box.cx, box.cy, { ...opts, verify: opts.verify !== false });
    out.tap = t;
    out.tapped = t.ok === true;
    if (!t.ok) out.err = `找到文字但点不动：${t.err}`;
    else out.changed = t.changed ?? null;
  }
  return out;
}

/** 把"要找的按钮"在候选里筛出来：先精确词匹配，再容错包含匹配。 */
function canonicalButtonFilter(buttons, text, picker) {
  const key = String(text).replace(/\s+/g, '');
  const exact = buttons.filter((b) => String(b.word).replace(/\s+/g, '') === key);
  if (exact.length) return exact;
  const fuzzy = buttons.filter((b) => picker([{ text: b.word, x: b.cx, y: b.cy, w: 1, h: 1 }], text).length > 0);
  return fuzzy;
}

/** 断言"某段文字从屏上消失"（弹窗关闭/页面切换的可靠判据，OCR 容错同 expectTextOnScreen）。 */
export async function expectTextGone(adb, serial, expect, opts = {}) {
  const r = await expectTextOnScreen(adb, serial, expect, opts);
  return { ...r, gone: r.ok === true && r.found === false };
}

export async function readDisplayBaseline(adb, serial) {
  const cmd = 'echo -n b=; settings get system screen_brightness; echo -n m=; settings get system screen_brightness_mode; echo -n t=; settings get system screen_off_timeout; echo -n s=; settings get global stay_on_while_plugged_in';
  const r = await shell(adb, serial, cmd, { timeoutMs: 15000 });
  const out = r.stdout ?? '';
  const get = (k) => {
    const m = new RegExp(`(?:^|\\n)${k}=(\\S*)`).exec(out);
    return m ? m[1] : 'null';
  };
  return {
    ok: r.code === 0,
    brightness: get('b'),
    mode: get('m'),
    timeout: get('t'),
    stayon: get('s'),
    ms: r.ms,
  };
}

/** 查当前是否处于托管状态（亮度 0 且系统醒着），以及设备侧保存的基线。 */
export async function headlessStatus(adb, serial) {
  const [base, st, raw] = await Promise.all([
    readDisplayBaseline(adb, serial),
    deviceState(adb, serial),
    shell(adb, serial, `cat ${HEADLESS_FILE} 2>/dev/null || echo __none__`, { timeoutMs: 10000 }),
  ]);
  let saved = null;
  const text = (raw.stdout ?? '').trim();
  if (text && text !== '__none__') {
    try {
      saved = JSON.parse(text);
    } catch {
      saved = null;
    }
  }
  return {
    ok: true,
    dim: String(base.brightness) === '0',
    awake: st.wakefulness === 'Awake',
    screenOn: st.screenOn,
    locked: st.locked,
    saved,
    current: base,
    ms: base.ms,
  };
}

/**
 * 进入息屏托管。返回 { ok, mode, applied, saved, verify }。
 * opts.mode: 'dim'（默认）| 'screenoff'
 */

/** 宿主侧基线备份：设备文件被删（cleanup/重启）时，仍能还原到最初的原始显示设置。 */
function hostBaselineFile(serial) {
  return path.join(os.tmpdir(), `dsh-phone-baseline-${String(serial).replace(/[^\w.-]/g, '_')}.json`);
}

function readHostBaseline(serial) {
  try {
    const f = hostBaselineFile(serial);
    if (!fs.existsSync(f)) return null;
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

function writeHostBaseline(serial, saved) {
  try {
    fs.writeFileSync(hostBaselineFile(serial), JSON.stringify(saved), 'utf8');
    return true;
  } catch {
    return false;
  }
}
export async function headlessOn(adb, serial, opts = {}) {
  const mode = opts.mode === 'screenoff' ? 'screenoff' : 'dim';

  // ⚠️ 基线的唯一来源必须是"没托管过时的原始值"。设备已在托管态时（例如宿主已 dim 过、
  // 或上一轮没还原成功），绝不能拿当前值当基线 —— 否则 672→0 会被记成 0→0，永远回不去。
  // 实测踩过：本地冒烟脚本在宿主已 dim 的状态下再托管一次，把 brightness=0 记成基线。
  // 规则：设备侧基线文件已存在就沿用里面的原始值，只刷新 mode/at。
  let saved = null;
  const prev = await shell(adb, serial, `cat ${HEADLESS_FILE} 2>/dev/null || echo __none__`, { timeoutMs: 8000 });
  const prevRaw = String(prev?.stdout ?? '').trim();
  if (prevRaw && !prevRaw.endsWith('__none__')) {
    try {
      const p = JSON.parse(prevRaw);
      if (p && p.brightness !== undefined) saved = { ...p, mode, at: new Date().toISOString() };
    } catch { /* 坏文件按没有处理 */ }
  }
  if (!saved) {
    // 设备侧文件缺失时先读一眼真实状态，别盲信宿主备份：
    //  · 亮度 > 0  → 屏幕是正常状态，当前读数就是可信基线（宿主备份可能是几天前的旧值）；
    //  · 亮度 = 0  → 说明还被上一轮托管着（文件被 cleanup 删了），这时才退到宿主备份。
    // 另外：自动亮度开着时读数本来就会漂（实测 672↔680），基线只是"还原方向"，不追求逐字节相等。
    const now = await readDisplayBaseline(adb, serial);
    const alreadyBlack = String(now.brightness).trim() === '0';
    const hostSaved = readHostBaseline(serial);
    if (alreadyBlack && hostSaved && hostSaved.brightness !== undefined) {
      saved = { ...hostSaved, mode, at: new Date().toISOString() };
    } else {
      saved = { mode, at: new Date().toISOString(), brightness: now.brightness, autoBrightness: now.mode, timeout: now.timeout, stayon: now.stayon };
      writeHostBaseline(serial, saved);
    }
  }
  const json = JSON.stringify(saved);
  await shell(adb, serial, `echo '${json}' > ${HEADLESS_FILE}`, { timeoutMs: 10000 });

  // 公共部分：关自动亮度（否则 0 会被环境光覆盖）、把休眠超时拉满防止自己灭屏
  const common = 'settings put system screen_brightness_mode 0; settings put system screen_off_timeout 2147483647';
  if (mode === 'dim') {
    await shell(adb, serial, `${common}; settings put system screen_brightness 0; svc power stayon true`, { timeoutMs: 20000 });
  } else {
    await shell(adb, serial, `${common}; settings put system screen_brightness 0; svc power stayon false; dumpsys deviceidle disable >/dev/null 2>&1; input keyevent KEYCODE_SLEEP`, { timeoutMs: 20000 });
    await sleep(800);
  }

  const verify = await headlessStatus(adb, serial);
  const okDim = mode === 'dim' ? verify.dim && verify.awake : !verify.screenOn;
  return {
    ok: okDim,
    mode,
    applied: true,
    saved: { brightness: saved.brightness, autoBrightness: saved.autoBrightness, timeout: saved.timeout, stayon: saved.stayon },
    verify,
    ms: verify.ms,
  };
}

/** 还原到进入托管之前的显示/电源设置（幂等；没有基线时只关掉托管副作用）。 */
export async function headlessOff(adb, serial) {
  const st = await headlessStatus(adb, serial);
  const saved = st.saved ?? {};
  const parts = [];
  if (saved.brightness && saved.brightness !== 'null') parts.push(`settings put system screen_brightness ${saved.brightness}`);
  if (saved.autoBrightness && saved.autoBrightness !== 'null') parts.push(`settings put system screen_brightness_mode ${saved.autoBrightness}`);
  if (saved.timeout && saved.timeout !== 'null') parts.push(`settings put system screen_off_timeout ${saved.timeout}`);
  if (saved.stayon && saved.stayon !== 'null') parts.push(`settings put global stay_on_while_plugged_in ${saved.stayon}`);
  parts.push('dumpsys deviceidle enable >/dev/null 2>&1');
  await shell(adb, serial, parts.join('; '), { timeoutMs: 20000 });
  await shell(adb, serial, `rm -f ${HEADLESS_FILE}`, { timeoutMs: 10000 });
  const after = await headlessStatus(adb, serial);
  // ⚠️ 自动亮度（screen_brightness_mode=1）开着时 system 亮度会随环境光漂（实测 672↔724），
  // 逐字节相等永远不成立 —— 判据放宽成"回到非 0 且与基线相差 ≤60"，模式必须一致。
  const curB = Number(after.current.brightness);
  const savedB = Number(saved.brightness);
  const restored = saved.brightness
    ? (Number.isFinite(curB) && curB > 0 && (!Number.isFinite(savedB) || Math.abs(curB - savedB) <= 60))
    : true;
  return { ok: restored, restored, saved, current: after.current, dim: after.dim, ms: after.ms };
}

// ── 录屏（screenrecord → pull）────────────────────────────────────────────
/**
 * 录一段屏幕。比"连续截图"便宜得多：一次 8 秒录制 ≈ 1 次截图的耗时，
 * 却覆盖整段交互（尤其是"弹窗什么时候冒出来的"这种只有录像才看得见的东西）。
 * ⚠️ 设备熄屏/锁屏时录出来是黑屏（只有几 KB），调用方应先看 deviceState().locked。
 */
export async function recordScreen(adb, serial, opts = {}) {
  const seconds = Math.min(Math.max(Math.round(Number(opts.seconds) || 8), 1), 180);
  const size = typeof opts.size === 'string' && /^\d+x\d+$/.test(opts.size) ? opts.size : '1280x720';
  const bitRate = Math.min(Math.max(Math.round(Number(opts.bitRate) || 6000000), 500000), 50000000);
  const remote = `${DEV_TMP}/dsh-rec.mp4`;
  const t0 = Date.now();
  await shell(adb, serial, `rm -f ${remote}`, { timeoutMs: 8000 });
  const rec = await shell(
    adb,
    serial,
    `screenrecord --time-limit ${seconds} --size ${size} --bit-rate ${bitRate} ${remote}`,
    { timeoutMs: seconds * 1000 + 25000 },
  );
  const stat = await shell(adb, serial, `stat -c %s ${remote}`, { timeoutMs: 8000 });
  const bytes = Number(String(stat.stdout || '').trim().split(/\r?\n/).pop() ?? 0) || 0;
  if (rec.code !== 0 || bytes <= 0) {
    await shell(adb, serial, `rm -f ${remote}`, { timeoutMs: 8000 });
    return {
      ok: false,
      ms: Date.now() - t0,
      seconds,
      size,
      err: `录制失败：${rec.stderr || rec.err || '没有生成文件'}（熄屏/锁屏时也会录成空文件）`,
    };
  }
  const local = path.join(os.tmpdir(), `dsh-rec-${Date.now()}.mp4`);
  const pull = await run(adb, ['-s', serial, 'pull', remote, local], { timeoutMs: 120000 });
  await shell(adb, serial, `rm -f ${remote}`, { timeoutMs: 8000 });
  if (pull.code !== 0 || !fs.existsSync(local)) {
    return { ok: false, ms: Date.now() - t0, seconds, size, bytes, err: `拉回失败：${pull.stderr || pull.err || ''}` };
  }
  const outBytes = fs.statSync(local).size;
  return { ok: true, path: local, bytes, outBytes, seconds, size, bitRate, ms: Date.now() - t0 };
}

// ── 点击后断言：屏上真的出现了这段文字吗 ──────────────────────────────────
/**
 * 截图 + OCR + 容错匹配。这是"动作真的生效了吗"唯一可靠的判据——
 * changed=true 只说明画面变了（比如弹窗被关掉），不说明点中了预期目标。
 */
export async function expectTextOnScreen(adb, serial, expect, opts = {}) {
  const t0 = Date.now();
  // 可选：先等画面不再变化再截（C 项）。默认不做——一帧 rawFrame ~0.75s，
  // 游戏里大概率等不到稳定（战斗演出永远在动），白花时间。
  const settle = opts.settle === true ? await settleScreen(adb, serial, opts) : null;
  // 断言走快路径（裸帧 → 主机编码 0.86s，而不是整屏 PNG 1.8s）：断言常在点击重试链上，
  // 每次省 1s 就是省一轮重试的时间。
  const shot = await capturePng(adb, serial, { crop: opts.crop, scale: opts.scale, fast: opts.fast });
  if (!shot.ok) return { ok: false, stage: 'capture', ms: Date.now() - t0, err: shot.err, secure: shot.secure, expect, settle };
  const ocr = await ocrPng(shot.buf, { lang: opts.lang || 'zh-Hans', timeoutMs: opts.timeoutMs, crop: shot.crop ?? null, scale: shot.scale ?? 1 });
  const hits = ocr.ok ? findLinesFuzzy(ocr.lines, expect) : [];
  const best = hits.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0))[0] ?? null;
  // OCR 自己失败（空图/超时/引擎异常）不是"屏上没有这段文字"：必须分开报，
  // 否则断言会诬告动作没生效（实测：设置页返回后截图瞬时失败 → 报"没找到"）。
  if (!ocr.ok) {
    return {
      ok: false,
      stage: 'ocr',
      found: false,
      expect,
      err: `OCR 不可用：${ocr.err ?? ocr.reason ?? '未知原因'}`,
      lineCount: 0,
      ms: Date.now() - t0,
      settle,
    };
  }
  return {
    ok: true,
    stage: 'ok',
    found: Boolean(best),
    expect,
    settle,
    hits: hits.length,
    best: best
      ? { text: best.text, x: best.x, y: best.y, w: best.w, h: best.h, distance: best.distance, exact: best.exact === true }
      : null,
    lineCount: ocr.lineCount ?? 0,
    ms: Date.now() - t0,
  };
}

// ───────────────────── 2026-12-01 第 2–4 批（D1 轮播 / D4 键盘 / D5 空白 / D3 读屏） ─────────────────────

/** 区域预设（比例制，横竖屏通用）。tools.js 的 resolveRegion 复用这份，避免两处漂移。 */
export const REGION_RATIOS = {
  dialog: [0.06, 0.22, 0.88, 0.56],
  bottom: [0, 0.72, 1, 0.28],
  top: [0, 0, 1, 0.28],
  center: [0.1, 0.3, 0.8, 0.4],
};

function clampInt(v, min, max) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), max);
}

/**
 * 区域 → 帧内矩形。region 可以是预设名（dialog/bottom/top/center）、{x,y,w,h}、或 null（整屏）。
 * 纯函数：给的是"帧尺寸"，不是自然尺寸 —— 横屏时两者不是一回事。
 */
export function rectOf(region, frameW, frameH) {
  const W = Number(frameW);
  const H = Number(frameH);
  if (!Number.isFinite(W) || !Number.isFinite(H) || W <= 0 || H <= 0) {
    return { ok: false, err: '要画面尺寸（frameW/frameH）才能换算区域' };
  }
  if (region === undefined || region === null || region === '') {
    return { ok: true, x: 0, y: 0, w: W, h: H, full: true };
  }
  if (typeof region === 'string') {
    const key = region.trim().toLowerCase();
    const r = REGION_RATIOS[key];
    if (!r) {
      return { ok: false, err: `不认识区域「${region}」，可选：${Object.keys(REGION_RATIOS).join(' / ')}，或给 {x,y,w,h}` };
    }
    return {
      ok: true,
      name: key,
      x: Math.round(r[0] * W),
      y: Math.round(r[1] * H),
      w: Math.round(r[2] * W),
      h: Math.round(r[3] * H),
      full: false,
    };
  }
  if (typeof region === 'object') {
    const x = clampInt(region.x, 0, W - 1);
    const y = clampInt(region.y, 0, H - 1);
    const w = clampInt(region.w, 1, W - x);
    const h = clampInt(region.h, 1, H - y);
    return { ok: true, x, y, w, h, full: x === 0 && y === 0 && w === W && h === H };
  }
  return { ok: false, err: '区域参数要给预设名或 {x,y,w,h}' };
}

/** 抓一帧 → 只按区域算指纹（一次传输，纯内存），轮播/探针都用它。 */
export async function sigRound(adb, serial, opts = {}) {
  const t0 = Date.now();
  const raw = await rawFrameRetry(adb, serial);
  if (!raw.ok) return { ok: false, err: raw.err, ms: Date.now() - t0 };
  const rect = rectOf(opts.region ?? null, raw.width, raw.height);
  if (!rect.ok) return { ok: false, err: rect.err, ms: Date.now() - t0 };
  const s = sigOfRaw(raw, rect.full ? null : rect, opts.step ?? 16);
  if (!s.ok) return { ok: false, err: s.err, ms: Date.now() - t0 };
  return {
    ok: true,
    sig: s.sig,
    rect,
    frame: { w: raw.width, h: raw.height },
    luma: lumaOfRaw(raw, rect.full ? null : rect),
    rawMs: raw.ms,
    ms: Date.now() - t0,
  };
}

/** 区域亮度均值/方差（空白与"加载中"判据，不额外抓帧）。 */
export function lumaOfRaw(raw, rect = null, step = 16) {
  if (!raw?.ok || !raw.data) return null;
  const st = Math.max(4, Number(step));
  const x0 = rect ? Math.max(0, rect.x) : 0;
  const y0 = rect ? Math.max(0, rect.y) : 0;
  const w = rect ? Math.min(rect.w, raw.width - x0) : raw.width;
  const h = rect ? Math.min(rect.h, raw.height - y0) : raw.height;
  let sum = 0;
  let sq = 0;
  let count = 0;
  let bright = 0;
  for (let y = y0; y + st < y0 + h; y += st) {
    for (let x = x0; x + st < x0 + w; x += st) {
      const i = (y * raw.width + x) * 4;
      const lum = 0.299 * raw.data[i] + 0.587 * raw.data[i + 1] + 0.114 * raw.data[i + 2];
      sum += lum;
      sq += lum * lum;
      if (lum > BLANK_BRIGHT_LEVEL) bright += 1;
      count += 1;
    }
  }
  if (!count) return null;
  const mean = sum / count;
  return {
    mean: Math.round(mean * 10) / 10,
    std: Math.round(Math.sqrt(Math.max(0, sq / count - mean * mean)) * 10) / 10,
    bright: Math.round((bright / count) * 1000) / 1000,
  };
}

/**
 * 连拍取指纹（D1 轮播取证）。
 *
 * 为什么不用 OCR：单轮 截图0.77s + OCR0.75s ≈ 1.6s，而轮播周期只有 1.4s —— 采样比信号还慢，
 * 永远"算完就换片"。所以先只抓帧算指纹（≈0.85s/帧），把"能看到几张、周期多长"量出来。
 * 为什么带随机抖动：0.85s 固定步长对 1.4s 周期是接近 2:1 的采样，会系统性漏掉同一张卡；
 * 抖动把相位打散，多采样几次就能覆盖整个周期（不抖时实测 5 次里有 3 次看到同一张）。
 */
/** 裸帧偶发截断（实测 length=1151498 < 2400*1080*4）→ 自动重试一次再放弃。 */
async function rawFrameRetry(adb, serial, tries = 2) {
  let last = null;
  for (let i = 0; i < Math.max(1, tries); i += 1) {
    const r = await rawFrame(adb, serial);
    if (r.ok) return r;
    last = r;
    if (i + 1 < tries) await sleep(150);
  }
  return last ?? { ok: false, err: '裸帧失败' };
}

/**
 * 轮播与动态入口 ────────────────────────────────────────────────────────
 *
 * 连拍取指纹（D1 轮播取证）。
 *
 * 真机实测（2026-12-01，BA 大廳）：卡面区 {1930,330,420,120} 能认出 5 张卡、
 * **每张 ≈2.7s、整圈 ≈13.3s**（不是我一开始算的 1.4s）。所以"周期"这两个字
 * 必须以实测为准，不能拿采样间隔冒充。
 */
export async function carouselTrack(adb, serial, opts = {}) {
  const t0 = Date.now();
  const count = clampInt(opts.count ?? 6, 2, 10);
  const maxMs = Number(opts.maxMs ?? 30000);
  const gapMs = Number(opts.gapMs ?? 0);
  const jitterMs = Number(opts.jitterMs ?? 300);
  const next = opts.next ?? Math.random;
  const label = opts.label !== false;
  const frames = [];
  const step = Number(opts.step ?? 16);
  for (let i = 0; i < count; i += 1) {
    if (Date.now() - t0 > maxMs) break;
    const frameStart = Date.now();
    const raw = await rawFrameRetry(adb, serial);
    if (!raw.ok) return { ok: false, err: raw.err, frames, ms: Date.now() - t0 };
    const rect = rectOf(opts.region ?? null, raw.width, raw.height);
    if (!rect.ok) return { ok: false, err: rect.err, frames, ms: Date.now() - t0 };
    const s = sigOfRaw(raw, rect.full ? null : rect, step);
    if (!s.ok) return { ok: false, err: s.err, frames, ms: Date.now() - t0 };
    let png = null;
    let text = '';
    if (label) {
      // 抓完就顺手编码 + OCR 一次，给这张卡贴上"它上面写着什么"——学习期只做一遍，
      // 之后 enter 就能用指纹轮询（0.85s/轮）而不是每轮 OCR（1.6s/轮）。
      const rgb = rgbaToRgb(raw, rect.full ? null : rect);
      png = pngEncode(pngScale(rgb, 1));
      const o = await ocrPng(png, { lang: opts.lang });
      if (o.ok && o.lines.length) {
        const joined = o.lines.map((l) => l.text.trim()).filter(Boolean);
        text = (joined.find((t) => t.length >= 2) ?? joined[0] ?? '').slice(0, 40);
      }
    }
    frames.push({ i, tMs: Date.now() - t0, rawMs: raw.ms, frameMs: Date.now() - frameStart, sig: s.sig, text, luma: lumaOfRaw(raw, rect.full ? null : rect) });
    if (i < count - 1) {
      const wait = gapMs + (jitterMs > 0 ? Math.round(next() * jitterMs) : 0);
      if (wait > 0) await sleep(wait);
    }
  }
  const tol = Number(opts.tolerance ?? 8);
  const cards = [];
  for (const f of frames) {
    let card = null;
    for (const c of cards) {
      const d = sigDistance({ ok: true, sig: c.sig }, { ok: true, sig: f.sig });
      if (d !== null && d <= tol) {
        card = c;
        break;
      }
    }
    if (!card) {
      card = { sig: f.sig, text: f.text, texts: [], frames: [], count: 0, firstMs: f.tMs, lastMs: f.tMs };
      cards.push(card);
    }
    card.count += 1;
    card.frames.push(f.i);
    card.lastMs = f.tMs;
    card.firstMs = Math.min(card.firstMs, f.tMs);
    if (f.text && !card.texts.includes(f.text)) card.texts.push(f.text);
    if (!card.text && f.text) card.text = f.text;
  }
  // 命名卡片：同一张卡多次 OCR 结果取最长的那条当标签
  for (const c of cards) {
    if (c.texts.length) c.text = [...c.texts].sort((a, b) => b.length - a.length)[0];
  }
  const gaps = [];
  for (const c of cards) {
    // 只认"再一次出现"（两次之间夹着别的卡）：连拍的同一张卡只是采样间隔，不是周期
    const reappeared = c.frames.some((i, k) => k > 0 && i - c.frames[k - 1] > 1);
    if (c.count >= 2 && reappeared) gaps.push((c.lastMs - c.firstMs) / (c.count - 1));
  }
  const periodMs = gaps.length ? Math.round(Math.min(...gaps)) : null;
  const pairs = [];
  for (let i = 0; i + 1 < frames.length; i += 1) {
    const d = sigDistance({ ok: true, sig: frames[i].sig }, { ok: true, sig: frames[i + 1].sig });
    pairs.push(d === null ? null : Math.round(d * 100) / 100);
  }
  // 帧耗时**含 OCR 贴标签**：以前只算截图（报 801ms），实测 1.48–1.69s/帧，
    // 于是得出"sig 轮询追得上"的错误结论 —— 认知错误比 bug 更贵，这里按整帧算。
    const frameMsList = frames.map((f) => f.frameMs ?? f.rawMs);
    const avgFrameMs = frameMsList.length ? Math.round(frameMsList.reduce((a, b) => a + b, 0) / frameMsList.length) : 0;
    const hint = periodMs
      ? `周期约 ${periodMs}ms；整帧 ${avgFrameMs}ms（含 OCR 贴标签）→ ${periodMs > avgFrameMs * 2
        ? `sig 轮询（≈${Math.round(avgFrameMs / 2)}ms/轮）追得上`
        : '单轮比周期的一半还长，只能靠抖动打散相位、多试几轮'}`
      : (frames.length && pairs.every((d) => d !== null && d < 1)
        ? '这几帧画面几乎没变 → 这块区域可能没在轮播（或选错了区域）'
        : '这几次采样没看到同一张卡重复 → 可能没在轮播，或采样混叠（调大 count / jitterMs）');
    return {
      ok: true,
      frames: frames.map((f) => ({ i: f.i, tMs: f.tMs, rawMs: f.rawMs, frameMs: f.frameMs, text: f.text, luma: f.luma })),
      cards: cards.map((c, idx) => ({ idx, text: c.text, texts: c.texts, sig: c.sig, count: c.count, frames: c.frames, firstMs: c.firstMs, lastMs: c.lastMs })),
      pairDeltas: pairs,
      periodMs,
      distinct: cards.length,
      step,
      spanMs: frames.length ? frames[frames.length - 1].tMs - frames[0].tMs : 0,
      avgFrameMs,
      ms: Date.now() - t0,
      hint,
    };
}

/** 轮播指纹存盘（学习一次，之后 enter 直接用）。放临时目录：丢了重学即可。 */
export function carouselFile(serial) {
  return path.join(TEMP_DIR, `carousel-${String(serial || 'default')}.json`);
}

export function saveCarousel(serial, payload) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  fs.writeFileSync(carouselFile(serial), JSON.stringify(payload), 'utf8');
  return carouselFile(serial);
}

export function loadCarousel(serial) {
  try {
    const f = carouselFile(serial);
    if (!fs.existsSync(f)) return { ok: false, err: `还没学过轮播（${f} 不存在）：先 action=track` };
    return { ok: true, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
  } catch (e) {
    return { ok: false, err: `读轮播指纹失败：${e.message}` };
  }
}

/**
 * 等轮播里的某一张出现 → 立刻点它（D1 的落地）。
 *
 * 两种判据：
 *   - `sig` 模式：已知指纹（`carouselTrack` 拿到的 cards[i].sig），单轮 ≈0.85s，能追上 1.4s 轮播；
 *   - `text` 模式：每轮 OCR（≈1.6s），只适合周期 >1.8s 的场景，但不需要先学指纹。
 * 命中后这次抓帧的坐标就是"卡片当时在的位置"，所以点的是刚看到的那一帧，不是几秒前的记忆。
 */
export async function carouselEnter(adb, serial, opts = {}) {
  const t0 = Date.now();
  const maxMs = Number(opts.maxMs ?? 20000);
  const tol = Number(opts.tolerance ?? 8);
  const textWant = opts.text ? String(opts.text) : '';
  const target = opts.sig ?? null;
  if (!target && !textWant) return { ok: false, ms: 0, err: '要给 sig（已知卡片指纹）或 text（卡片上的字）' };
  const attempts = [];
  let lastErr = '';
  while (Date.now() - t0 < maxMs) {
    if (target) {
      // step 必须与 track 时一致，否则两个指纹长度不同 → sigDistance 返回 null，
      // 打日志时 `Math.round(null*100)/100` 会变成漂亮的 "d=0"，看着像"每次都一样"。
      // 2026-12-01 真机 26 轮全是 d=0 就是这个假象（track 用 24、enter 用 16）。
      const round = await sigRound(adb, serial, { ...opts, step: opts.step ?? 16 });
      if (!round.ok) {
        lastErr = round.err;
        attempts.push({ ok: false, err: round.err, ms: round.ms });
        await sleep(200);
        continue;
      }
      const d = sigDistance({ ok: true, sig: target }, { ok: true, sig: round.sig });
      if (d === null) {
        // 指纹不可比：不猜、不空转，直接说清楚原因
        return {
          ok: false, mode: 'sig', rounds: attempts.length + 1, attempts: attempts.slice(-4), ms: Date.now() - t0,
          err: `指纹不可比（track 拿到了 ${target.length} 个采样、现在这轮 ${round.sig.length} 个）：`
            + '多半是 track 与 enter 的 region / step 不一致，重新 track 一次并把同一组参数用在 enter 上',
        };
      }
      const hitNow = d <= tol;
      attempts.push({ ok: true, d: Math.round(d * 100) / 100, luma: round.luma, ms: round.ms, hit: hitNow });
      if (hitNow) {
        const cx = round.rect.x + Math.round(round.rect.w / 2);
        const cy = round.rect.y + Math.round(round.rect.h / 2);
        const tap = await tapPoint(adb, serial, cx, cy, { human: opts.human, next: opts.next, verify: opts.verify });
        return {
          ok: tap.ok, mode: 'sig', distance: Math.round(d * 100) / 100, x: cx, y: cy, tap,
          rounds: attempts.length, attempts, ms: Date.now() - t0,
        };
      }
      continue;
    }
    const f = await findText(adb, serial, { text: textWant, lang: opts.lang, region: opts.region, crop: opts.crop ?? null, fuzzy: true });
    if (!f.ok) {
      lastErr = f.err ?? '找字失败';
      attempts.push({ ok: false, err: f.err, ms: f.ms });
      await sleep(200);
      continue;
    }
    const best = f.found ? { text: f.text, cx: f.x, cy: f.y, distance: f.distance ?? 0 } : null;
    attempts.push({ ok: true, lines: f.lineCount ?? 0, found: Boolean(best), ms: f.ms, best: best ? best.text : null });
    if (best) {
      const tap = await tapPoint(adb, serial, best.cx ?? best.x + Math.round(best.w / 2), best.cy ?? best.y + Math.round(best.h / 2), { human: opts.human, next: opts.next, verify: opts.verify });
      return {
        ok: tap.ok, mode: 'text', found: best.text, x: tap.x, y: tap.y, tap,
        rounds: attempts.length, attempts, ms: Date.now() - t0,
      };
    }
  }
  return {
    ok: false,
    rounds: attempts.length,
    attempts: attempts.slice(-8),
    ms: Date.now() - t0,
    err: `等了 ${maxMs}ms 没等到目标${lastErr ? `（最后错误：${lastErr}）` : ''}`,
    hint: target
      ? 'sig 模式每轮 ≈0.85s；若一直不命中，先用 phone_carousel action=track 重新学指纹'
      : 'text 模式每轮 ≈1.6s，只适合周期 >1.8s 的轮播；1.4s 级别的请先 track 拿 sig',
  };
}

/**
 * 输入法弹没弹、遮住屏幕多高（D4 键盘遮挡）。
 * 依据：无障碍树里输入法窗口的节点（pkg 含 inputmethod，或 cls 是 Gboard/搜狗等 IME 容器）。
 */
export async function inputState(adb, serial, opts = {}) {
  const t0 = Date.now();
  const dump = await uiDump(adb, serial, { cache: opts.cache !== false });
  if (!dump.ok) return { ok: false, err: dump.err, ms: Date.now() - t0 };
  const imeNodes = dump.nodes.filter((n) => /inputmethod|keyboard|gboard|sogou|baidu\.input/i.test(`${n.pkg} ${n.cls}`));
  const clickableTop = imeNodes.filter((n) => n.clickable || n.text || n.desc);
  const tops = clickableTop.map((n) => n.y1).filter((v) => Number.isFinite(v));
  const top = tops.length ? Math.min(...tops) : null;
  const shown = Boolean(imeNodes.length) && top !== null;
  return {
    ok: true,
    keyboard: { shown, top, height: top !== null ? Math.max(0, (dump.frame?.h ?? 0) - top) : null, nodes: imeNodes.length },
    frame: dump.frame ?? null,
    ms: Date.now() - t0,
    note: shown ? `输入法挡住了 y>${top} 的区域：点这个范围以下会被键盘吞掉（先收键盘或滚上来）` : undefined,
  };
}

const OPTION_MARKS = { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E', F: 'F', '①': 'A', '②': 'B', '③': 'C', '④': 'D', '⑤': 'E', '⑥': 'F', 'Ⓐ': 'A', 'Ⓑ': 'B', 'Ⓒ': 'C', 'Ⓓ': 'D' };
const OPTION_RE = /^([A-Fa-f]|[①②③④⑤⑥]|[Ⓐ-Ⓓ])\s*[.．、,，:：)）]?\s*/;

/** 收起输入法：键盘在前台时 BACK 只收键盘（不会退页面）。纯 adb，无 root。 */
export async function hideKeyboard(adb, serial) {
  const t0 = Date.now();
  await shell(adb, serial, 'input keyevent 4', { timeoutMs: 10000 });
  await sleep(260);
  const ks = await inputState(adb, serial, { cache: false });
  return {
    ok: ks.ok === true && ks.keyboard?.shown === false,
    keyboard: ks.keyboard ?? null,
    ms: Date.now() - t0,
    err: ks.ok === true ? null : ks.err,
  };
}

const CJK_RE = /[\u3400-\u9fff]/;
const stripSpace = (s) => String(s ?? '').replace(/\s+/g, '');

/**
 * 拼音候选条上找目标汉字。
 * 返回 `{ok, index, candidate, candidates, box}`——纯函数，方便单测。
 */
/** 一行 OCR 经常把几个候选连成一句（"凸侧视测试"）：按字宽比例把目标词的位置算出来。 */
function subBox(line, cand, want) {
  const idx = cand.indexOf(want);
  if (idx < 0) return null;
  const chW = (line.w ?? 0) / Math.max(1, cand.length);
  return {
    ...line,
    x: Math.round((line.x ?? 0) + idx * chW),
    y: line.y,
    w: Math.round(chW * want.length),
    h: line.h,
    cand: want,
  };
}

/**
 * 候选条常常把几个候选连成一句（"凸 侧 视 测 试" 这种 OCR 带空格的行，或 "测试测试册数" 这种
 * 干脆连在一起）。这里先按空格切成 token（token 内的位置按字宽比例算），再按"整行相等"兜底。
 */
/**
 * 从无障碍树里捞出输入法候选条。
 * 候选行的特征（本机实测，搜狗 24 键）：一簇横向排列的 TextView，
 * 每个宽 90–200px、高 40–70px、y 在屏幕 55%–72% 之间、clickable=false。
 * 返回 [{text,x,y,w,h,cx,cy}]，按 x 从左到右。
 */
/** 从候选节点里挑目标词：整条相等 > 前缀 > 包含 > 单字。纯函数。 */
export function pickCandidateNode(cands = [], target = '') {
  const want = String(target).replace(/\s+/g, '');
  const list = (cands || []).filter((c) => c && c.text);
  if (!want) return { ok: false, candidates: list.map((c) => c.text) };
  const rank = (t) => (t === want ? 0 : t.startsWith(want) ? 1 : t.includes(want) ? 2 : want.includes(t) ? 3 : 99);
  const scored = list
    .map((c) => ({ box: c, candidate: c.text, score: rank(String(c.text).replace(/\s+/g, '')) }))
    .filter((x) => x.score < 99)
    .sort((a, b) => a.score - b.score || (a.box.x || 0) - (b.box.x || 0));
  if (!scored.length) return { ok: false, candidates: list.map((c) => c.text) };
  const best = scored[0];
  return { ok: true, candidate: best.candidate, box: best.box, candidates: list.map((c) => c.text) };
}

export function imeCandidatesFromNodes(nodes = [], opts = {}) {
  const frameH = Number(opts.frameH) || 2400;
  const frameW = Number(opts.frameW) || 1080;
  const y0 = Number.isFinite(opts.y0) ? opts.y0 : Math.round(frameH * 0.50);
  const y1 = Number.isFinite(opts.y1) ? opts.y1 : Math.round(frameH * 0.74);
  const minCount = Number.isFinite(opts.minCount) ? opts.minCount : 3;
  const maxGap = Number.isFinite(opts.maxGap) ? opts.maxGap : 40;
  const rows = nodes.filter(function (n) {
    if (!n || !n.text) return false;
    const t = String(n.text).trim();
    if (!/^[\u3400-\u9fff]{1,8}$/.test(t.replace(/\s+/g, ""))) return false;
    if (n.y1 < y0 || n.y1 > y1) return false;
    const w = Number(n.w) || 0;
    const h = Number(n.h) || 0;
    if (w < 40 || w > 320) return false;
    if (h < 24 || h > 140) return false;
    return true;
  });
  // 只保留"同一行"的那一簇（同一输入法的候选行 y 基本一致）
  const byLine = new Map();
  for (const n of rows) {
    const key = Math.round((n.y1 + (n.h || 0) / 2) / 40);
    if (!byLine.has(key)) byLine.set(key, []);
    byLine.get(key).push(n);
  }
  let best = [];
  for (const list of byLine.values()) if (list.length > best.length) best = list;
  let out = best
    .filter((n) => (n.x1 || 0) >= 0 && (n.x1 || 0) < frameW)
    .sort((a, b) => (a.x1 || 0) - (b.x1 || 0))
    .map((n) => ({
      text: String(n.text).replace(/\s+/g, ""),
      x: n.x1, y: n.y1, w: n.w, h: n.h,
      cx: Math.round((n.x1 || 0) + (n.w || 0) / 2),
      cy: Math.round((n.y1 || 0) + (n.h || 0) / 2),
    }));
  // 候选条是"紧挨着排的一串"；搜索建议/列表行是"隔很远的两三个"。
  // 所以要求：够多（≥minCount）且相邻间隙 ≤ maxGap，否则不认。
  if (out.length < minCount) return [];
  const tight = out.every((n, i) => i === 0 || n.x - (out[i - 1].x + out[i - 1].w) <= maxGap);
  return tight ? out : [];
}

/** 走无障碍树读候选条。**结论：这条在这台机不可用**（原因见 err 文案）——
 * 输入法是独立窗口（\`Window #8 InputMethod\`），\`uiautomator dump\` 只覆盖焦点应用窗口，
 * 候选条不进树；dump 本身还要 2.6s，比 OCR 候选带（≈1.5s）慢。只在显式 engine:"a11y" 时走。
 */
export async function imeCandidatesA11y(adb, serial, opts = {}) {
  const t0 = Date.now();
  const dump = await uiDump(adb, serial, { cache: opts.cache === true, fresh: opts.fresh === true });
  const dumpMs = Date.now() - t0;
  if (!dump.ok) return { ok: false, engine: "a11y", dumpMs, err: "无障碍树抱不出：" + (dump.err || "") };
  const kbNode = (dump.nodes || []).find((n) => /inputmethod|keyboard|softinput/i.test(`${n.cls || ''} ${n.pkg || ''}`));
  const st = await imeState(adb, serial);
  const imeH = st.height;
  const kb = { shown: st.shown || Boolean(kbNode), height: imeH, method: st.methodId, node: kbNode ? `${kbNode.pkg}/${kbNode.cls}` : null };
  const cands = imeCandidatesFromNodes(dump.nodes, {
    frameW: dump.frame && dump.frame.w,
    frameH: dump.frame && dump.frame.h,
    minCount: opts.minCount,
    maxGap: opts.maxGap,
  });
  if (!cands.length) {
    return {
      ok: false, engine: "a11y", dumpMs, reused: dump.reused === true, candidates: [], keyboard: kb,
      err: kb.shown
        ? `键盘确实在（高 ${imeH}px），但输入法窗口不进无障碍树：uiautomator dump 只覆盖焦点应用窗口，候选条读不到`
        : "现在没有键盘：`input text` 不会弹出输入法，先点一下输入框",
      ms: Date.now() - t0,
    };
  }
  return {
    ok: true, engine: "a11y", dumpMs, reused: dump.reused === true, candidates: cands,
    keyboard: kb, ms: Date.now() - t0,
  };
}
export function pickCandidate(lines = [], target = '', opts = {}) {
  const want = stripSpace(target);
  const minY = Number.isFinite(opts.minY) ? opts.minY : -Infinity;
  const pool = lines
    .filter((l) => l && typeof l.text === 'string')
    .filter((l) => (l.y ?? 0) + (l.h ?? 0) >= minY)
    .sort((a, b) => (b.y ?? 0) - (a.y ?? 0)); // 越靠键盘越可能是候选行

  // 1) 逐 token：OCR 出来带空格的行，几乎每个空格就是一个候选的分界
  const tokens = [];
  for (const l of pool) {
    const raw = l.text;
    const chars = raw.length;
    if (!chars) continue;
    const chW = (l.w ?? 0) / chars;
    let i = 0;
    for (const tok of raw.split(/\s+/)) {
      const at = raw.indexOf(tok, i);
      if (!tok) continue;
      i = at + tok.length;
      const cand = stripSpace(tok);
      if (!cand || cand.length < want.length || !/[\u3400-\u9fff]/.test(cand)) continue;
      tokens.push({
        cand,
        line: l,
        box: {
          ...l,
          x: Math.round((l.x ?? 0) + at * chW),
          w: Math.round(chW * tok.length),
          y: l.y,
          h: l.h,
        },
      });
    }
  }
  const names = [...new Set(tokens.map((t) => t.cand))];
  const hit = tokens.find((t) => t.cand === want) ?? tokens.find((t) => t.cand.startsWith(want));
  if (hit) return { ok: true, candidate: hit.cand, candidates: names, box: hit.box, exact: hit.cand === want };

  // 2) 兜底：整行（含"没有空格、几个候选连成一行"的情况）→ 按字宽比例切
  for (const l of pool) {
    const cand = stripSpace(l.text);
    if (!cand || cand.length < want.length) continue;
    if (cand === want) return { ok: true, candidate: want, candidates: names, box: l, exact: true };
    const sb = subBox(l, cand, want);
    if (sb) return { ok: true, candidate: want, candidates: names, box: sb, split: true };
  }
  return { ok: false, candidate: null, candidates: names, box: null };
}

/**
 * 输入法状态：是否弹着、窗口多高、当前是哪个输入法。
 * 为什么需要它：候选条正好贴在输入法窗口上沿，而"上沿在哪"只有这里说得准；
 * 屏幕比例只是它的兜底。注意 `mInputMethodWindowVisibleHeight` 不是每次都打印（实测间歇出现），
 * 所以"有键盘"要用 `mInputShown=true` 判，高度只是锦上添花。
 */
export async function imeState(adb, serial) {
  const r = await shell(adb, serial, 'dumpsys input_method', { timeoutMs: 8000 });
  if (!r.ok || !r.stdout) return { shown: false, height: 0, methodId: '', err: r.err || 'dumpsys 无输出' };
  const shown = /mInputShown=true/.test(r.stdout);
  const h = Number((/mInputMethodWindowVisibleHeight=(\d+)/.exec(r.stdout) || [])[1] || 0);
  const methodId = String((/mCurMethodId=([\w.]+)/.exec(r.stdout) || [])[1] || '');
  return { shown, height: h > 0 && h < 2000 ? h : 0, methodId };
}

/** 兼容旧名：只要高度。 */
export async function imeWindowHeight(adb, serial) {
  return (await imeState(adb, serial)).height;
}

/**
 * 中文输入（无 root、拟人化也能用）：输入 ASCII 拼音 → 截候选条 → OCR 选出目标汉字 → 点它。
 *
 * 这是实测出来的路径：这台机的 24 键键盘不吞中文，`input text nihaoma` 后候选条出现
 * 「你好吗」，点候选即可填入。**不需要 ADBKeyboard**（拟人状态下也就不必切输入法）。
 *
 * 参数：`{text:'你好吗', pinyin:'nihaoma', engine:'ocr'|'a11y'|'auto', human}`；
 * 返回 `{ok, engine, typed, candidate, candidates, tapped, t:{type,ime,cap,ocr,tap}, ms, err}`。
 */
export async function typeChinese(adb, serial, opts = {}) {
  const t0 = Date.now();
  const text = String(opts.text ?? '').trim();
  const pinyin = String(opts.pinyin ?? '').trim().toLowerCase();
  if (!text) return { ok: false, err: '要给要输入的中文（text）', ms: Date.now() - t0 };
  if (!pinyin) {
    return {
      ok: false, ms: Date.now() - t0,
      err: `中文「${text}」需要配拼音（pinyin 参数，全拼、带不带 '\'' 都行），例如 phone_type{text:"你好吗", pinyin:"nihaoma"}：这台机靠"打字→候选条→点候选"输入，没有拼音就无从下手`,
      hint: '想完全绕开输入法，用 phone_deeplink 直达（bilibili://search?keyword=… 这种）；或者 human=false 时走 ADBKeyboard（未安装）',
    };
  }
  const t = { type: 0, ime: 0, cap: 0, ocr: 0, tap: 0 };
  // 1) 先敲拼音
  const tType = Date.now();
  const typed = await typeText(adb, serial, pinyin, { human: opts.human === true, next: opts.next });
  t.type = Date.now() - tType;
  if (!typed.ok) return { ok: false, stage: 'type', err: typed.err, t, ms: Date.now() - t0 };

  // 1.5) 无障碍引擎：一条 dump 直接拿到候选条。
  //      本机结论（2026-12-01 实测，别再试第二次）：**这条基本不可用** —— 输入法是独立窗口
  //      （`Window #8 InputMethod`），`uiautomator dump` 只覆盖焦点窗口，候选条根本不在树里；
  //      dump 本身还要 2.6s。所以只在显式要求时走，且失败原因会如实说明。
  const engine = String(opts.engine ?? 'ocr').toLowerCase();
  if (engine === 'a11y' || engine === 'auto') {
    const a11y = await imeCandidatesA11y(adb, serial, { cache: opts.cache === true });
    if (a11y.ok) {
      const pick = pickCandidateNode(a11y.candidates, text);
      if (pick.ok) {
        const tTap = Date.now();
        const tap = await tapPoint(adb, serial, pick.box.cx, pick.box.cy, {
          human: opts.human === true, next: opts.next, space: 'frame',
        });
        t.tap = Date.now() - tTap;
        return {
          ok: tap.ok === true, engine: 'a11y', typed: pinyin, candidate: pick.candidate,
          candidates: pick.candidates, tapped: { x: pick.box.cx, y: pick.box.cy }, tap,
          a11yMs: a11y.dumpMs, reused: a11y.reused, t, ms: Date.now() - t0,
          err: tap.ok ? null : tap.err,
        };
      }
      if (engine === 'a11y') {
        return {
          ok: false, stage: 'candidate', engine: 'a11y', typed: pinyin,
          err: `无障碍树里那簇节点没有「${text}」`, candidates: pick.candidates,
          a11yMs: a11y.dumpMs, t, ms: Date.now() - t0,
        };
      }
    } else if (engine === 'a11y') {
      return {
        ok: false, stage: 'dump', engine: 'a11y', err: a11y.err, a11yMs: a11y.dumpMs,
        keyboard: a11y.keyboard, t, ms: Date.now() - t0,
        hint: '改用 engine:"ocr"（这台机上它是唯一能用的路）；或用 phone_deeplink 直接带参数',
      };
    }
  }

  // 2) 候选条 = 输入法窗口上沿那一条。上沿用 dumpsys 拿准确值（一次 shell ≈0.15s），
  //    拿不到再退回屏幕比例带（52%–70%）：键盘按键行（约 67% 以下）只会贡献字母，不干扰汉字匹配。
  const frameH = Number(opts.frameH) || 2400;
  const frameW = Number(opts.frameW) || 1080;
  const tIme = Date.now();
  const st = await imeState(adb, serial);
  const imeH = st.height;
  t.ime = Date.now() - tIme;
  let y0;
  let y1;
  if (imeH > 0) {
    const top = frameH - imeH;
    y0 = Math.max(0, top - 240);
    y1 = Math.min(frameH, top + 40);
  } else {
    y0 = Math.round(frameH * 0.52);
    y1 = Math.round(frameH * 0.70);
  }
  const crop = { x: 0, y: y0, w: frameW, h: Math.max(200, y1 - y0) };
  const nearest = Math.max(200, Math.round(frameH * 0.06));

  // 3) 候选条可能晚一拍才出来 → 最多试 3 轮（每轮 +180ms）
  let last = null;
  for (let i = 0; i < 3; i += 1) {
    if (i > 0) await sleep(180);
    const tCap = Date.now();
    const shot = await capturePng(adb, serial, { crop });
    t.cap += Date.now() - tCap;
    if (!shot.ok) { last = { ok: false, err: `候选条截图失败：${shot.err}`, t, ms: Date.now() - t0 }; continue; }
    const tOcr = Date.now();
    const ocr = await ocrPng(shot.buf, { lang: opts.lang || 'zh-Hans', crop: shot.crop, scale: shot.scale });
    t.ocr += Date.now() - tOcr;
    if (!ocr.ok) { last = { ok: false, err: `候选条 OCR 失败：${ocr.err}`, t, ms: Date.now() - t0 }; continue; }
    const pick = pickCandidate(ocr.lines, text, { minY: y1 - nearest });
    if (!pick.ok) {
      last = {
        ok: false, stage: 'candidate', err: `候选条里没有「${text}」`, candidates: pick.candidates,
        crop, ms: Date.now() - t0,
      };
      continue;
    }
    const b = pick.box;
    const cx = Math.round(b.x + b.w / 2);
    const cy = Math.round(b.y + b.h / 2);
    const tTap = Date.now();
    const tap = await tapPoint(adb, serial, cx, cy, { human: opts.human === true, next: opts.next, space: 'frame', frameW, frameH });
    t.tap = Date.now() - tTap;
    return {
      ok: tap.ok === true, engine: 'ocr', typed: pinyin, candidate: pick.candidate, candidates: pick.candidates,
      tapped: { x: cx, y: cy }, tap, keyboard: null, crop, imeHeight: imeH, t, ms: Date.now() - t0,
      err: tap.ok ? null : tap.err,
    };
  }
  return { ...(last ?? { ok: false }), ms: Date.now() - t0, typed: pinyin };
}

/**
 * ADBKeyboard（engine A）：中文用它的广播输入，比"拼音→候选条→点候选"快一个数量级。
 *
 * 实测（2026-12-01，K40）：装好后 `am broadcast -a ADB_INPUT_B64 --es msg <base64>` 直接把
 * 整串中文塞进当前输入框；`ADB_INPUT_TEXT` 也能用，但中文要过 shell 引号，B64 更省心
 * （base64 全是 ASCII，quoted 不坏）。
 *
 * 与拟人化的关系（用户口径）：拟人开 → 走拼音/候选条（C），慢但像真人在打字；
 * 拟人关 → 直接走 ADBKeyboard（A），快，但输入法会被短暂换成 ADBKeyboard（用完还原）。
 */
export const ADB_IME_ID = 'com.android.adbkeyboard/.AdbIME';
export const ADB_IME_PKG = 'com.android.adbkeyboard';

/** 当前默认输入法 id（`settings get secure default_input_method`，≈60ms）。 */
export async function imeCurrent(adb, serial) {
  const r = await shell(adb, serial, 'settings get secure default_input_method', { timeoutMs: 6000 });
  const id = String(r.stdout || '').trim();
  return id && id !== 'null' ? id : '';
}

/** 切换默认输入法；返回 `{ok, prev, id, changed, ms}`（prev 用于还原）。 */
export async function imeSet(adb, serial, id) {
  const t0 = Date.now();
  const target = String(id || '').trim();
  if (!target) return { ok: false, err: '要切到哪个输入法？', ms: Date.now() - t0 };
  const prev = await imeCurrent(adb, serial);
  if (prev === target) return { ok: true, prev, id: target, changed: false, ms: Date.now() - t0 };
  const r = await shell(adb, serial, `ime set ${target}`, { timeoutMs: 8000 });
  const ok = r.ok && !/Unknown input method|Error/i.test(`${r.stdout}${r.stderr}`);
  return { ok, prev, id: target, changed: ok, out: (r.stdout || '').trim(), err: ok ? null : (r.stderr || r.stdout || 'ime set 失败'), ms: Date.now() - t0 };
}

/** ADBKeyboard 是否已装（`pm list packages`，≈150ms；60s 内存缓存）。 */
const adbImeCache = new Map();
export async function adbImeReady(adb, serial, opts = {}) {
  const key = String(serial);
  const ttl = Number(opts.ttlMs ?? 60000);
  const hit = adbImeCache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < ttl) return hit.ready;
  const r = await shell(adb, serial, `pm list packages ${ADB_IME_PKG}`, { timeoutMs: 8000 });
  const ready = r.ok && new RegExp(`package:${ADB_IME_PKG}\\s*$`, 'm').test(String(r.stdout || ''));
  adbImeCache.set(key, { at: Date.now(), ready });
  return ready;
}

/**
 * 用 ADBKeyboard 输入一串任意文本（中文/emoji 都行）：切输入法 → 广播 → 还原。
 *
 * 参数：`{text, clear, restore=true, timeoutMs}`；
 * 返回 `{ok, ms, engine:'adbime', switched, prev, restored, bytes}`。
 */
export async function typeAdbIme(adb, serial, opts = {}) {
  const t0 = Date.now();
  const text = String(opts.text ?? '');
  if (!text) return { ok: false, err: '要输入什么？', ms: Date.now() - t0 };
  const ready = opts.assumeReady === true ? true : await adbImeReady(adb, serial, { fresh: opts.fresh === true });
  if (!ready) {
    return {
      ok: false, engine: 'adbime', needInstall: true, ms: Date.now() - t0,
      err: `没装 ADBKeyboard（${ADB_IME_PKG}）：须在手机上装好并把 ${ADB_IME_ID} 加进「已启用的输入法」`,
    };
  }
  const prev = await imeCurrent(adb, serial);
  const switched = prev !== ADB_IME_ID;
  if (switched) {
    const s = await imeSet(adb, serial, ADB_IME_ID);
    if (!s.ok) return { ok: false, engine: 'adbime', stage: 'ime-set', prev, err: s.err, ms: Date.now() - t0 };
    await sleep(300);
  }
  if (opts.clear === true) {
    await shell(adb, serial, 'am broadcast -a ADB_CLEAR_TEXT', { timeoutMs: 8000 });
    await sleep(120);
  }
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const r = await shell(adb, serial, `am broadcast -a ADB_INPUT_B64 --es msg ${b64}`, { timeoutMs: 8000 });
  const sent = r.ok && /Broadcast completed: result=0/.test(String(r.stdout || ''));
  // 提交是异步的：太早切走输入法会丢掉待提交的文本（实测 100ms 就丢）。
  // 默认不还原——输入法状态跟着拟人开关走（phone_mode 负责切换），下一次调用也不用再换。
  await sleep(Number(opts.settleMs ?? 260));
  let restored = false;
  if (opts.restore === true && switched && prev) {
    const back = await imeSet(adb, serial, prev);
    restored = back.ok;
  }
  return {
    ok: sent, engine: 'adbime', bytes: Buffer.byteLength(text, 'utf8'), b64Len: b64.length,
    switched, prev, restored, out: (r.stdout || '').trim(),
    err: sent ? null : (r.stderr || r.stdout || 'broadcast 没有回 result=0'),
    ms: Date.now() - t0,
  };
}

/**
 * 确保当前输入法不是 ADBKeyboard（拟人模式要候选条，ADBKeyboard 没有候选条）。
 * 从「已启用的输入法」里挑第一个不是 ADBKeyboard 的切回去。
 */
export async function imeEnsureNormal(adb, serial) {
  const t0 = Date.now();
  const cur = await imeCurrent(adb, serial);
  const en = await shell(adb, serial, 'settings get secure enabled_input_methods', { timeoutMs: 6000 });
  const ids = String(en.stdout || '').split(':').map((s) => s.trim()).filter(Boolean);
  // 优先用实测能出候选条的输入法（注入的拼音会被它当组合串）：讯飞 > 搜狗 > 其它
  const prefer = ['com.iflytek.inputmethod.miui/.FlyIME', 'com.sohu.inputmethod.sogou.xiaomi/.SogouIME'];
  const normal = prefer.find((id) => ids.includes(id) && id !== ADB_IME_ID) || ids.find((id) => id && id !== ADB_IME_ID);
  if (cur && cur !== ADB_IME_ID && (!normal || prefer.includes(cur) || cur === normal)) {
    return { ok: true, prev: cur, changed: false, ms: Date.now() - t0 };
  }
  if (!normal) return { ok: false, prev: cur, err: '没有可用的普通输入法（已启用的输入法里只有 ADBKeyboard）', ms: Date.now() - t0 };
  const s = await imeSet(adb, serial, normal);
  return { ok: s.ok, prev: cur, id: normal, changed: s.ok, err: s.err || null, ms: Date.now() - t0 };
}

/** 把 OCR 行按"行带"聚起来（同一行里的碎片文字归为一组）。纯函数，可单测。 */
export function groupRows(lines = []) {
  const rows = [];
  const sorted = [...lines].filter((l) => l && typeof l.text === 'string').sort((a, b) => a.y - b.y || a.x - b.x);
  for (const l of sorted) {
    const cy = l.cy ?? l.y + Math.round((l.h ?? 0) / 2);
    const row = rows.find((r) => Math.abs(r.cy - cy) <= Math.max(6, Math.round((r.h || l.h || 10) * 0.6)));
    if (row) {
      row.lines.push(l);
      row.cy = (row.cy * (row.lines.length - 1) + cy) / row.lines.length;
      row.h = Math.max(row.h, l.h ?? 0);
      row.y2 = Math.max(row.y2, (l.y ?? 0) + (l.h ?? 0));
      row.x1 = Math.min(row.x1, l.x ?? 0);
    } else {
      rows.push({ cy, h: l.h ?? 0, y2: (l.y ?? 0) + (l.h ?? 0), x1: l.x ?? 0, lines: [l] });
    }
  }
  return rows.map((r) => ({ ...r, lines: r.lines.sort((a, b) => a.x - b.x), text: r.lines.map((l) => l.text).join(' ') }));
}

/**
 * 从一屏 OCR 行里拆出「题面 + 选项 + 进度 + 是否被裁」（D3 结构化读屏）。
 * 为什么不能只给行列表：WebView 里没有无障碍节点，选项圆标 A/B/C/D 和正文是散落的行，
 * 直接按坐标点很容易点到"上一题的选项"或点在圆标和文字之间的缝里。
 */
/** 进度读数是否可信：分母比分子大两个数量级（"138/240" 撞上 "445,370,226" 拼出来的
 * "138/240445"）就不是进度，是两段互不相干的数字被正则缝在了一起。 */
function saneProgress(pg) {
  if (!pg || !Number.isFinite(pg.num) || !Number.isFinite(pg.den)) return null;
  // 游戏里的计数基本是 3 位数以内（N/10、N/240、N/999）；4 位分母几乎一定是两段数字被缝在一起
  if (pg.num < 0 || pg.den <= 1 || pg.den > 999 || pg.num > 999) return null;
  if (pg.num > pg.den) return null;
  return pg;
}

export function parseChoiceBlock(lines = [], opts = {}) {
  const frameH = Number(opts.frameH ?? 0);
  const rows = groupRows(lines);
  const options = [];
  const questionParts = [];
  let progress = null;
  const leftovers = [];
  for (const row of rows) {
    const texts = row.lines.map((l) => l.text.trim()).filter(Boolean);
    const first = texts[0] ?? '';
    const m = OPTION_RE.exec(first);
    const mark = m ? OPTION_MARKS[m[1].toUpperCase()] ?? OPTION_MARKS[m[1]] ?? '' : '';
    const restText = m ? first.slice(m[0].length) : first;
    const looksMarker = Boolean(mark) && (restText.trim().length === 0 || texts.length > 1 || m[0].length >= 1);
    if (looksMarker && options.length < 8) {
      const body = [restText.trim(), ...texts.slice(1).map((t) => t.trim())].filter(Boolean).join(' ').trim();
      const box = row.lines.find((l) => (l.text ?? '').trim().startsWith(m[1])) ?? row.lines[0];
      options.push({
        key: mark,
        text: body,
        textOnly: body.length === 0,
        x: box?.x ?? row.x1,
        y: box?.y ?? Math.round(row.cy - (row.h || 0) / 2),
        w: box?.w ?? 0,
        h: box?.h ?? row.h,
        cx: (box?.x ?? row.x1) + Math.round((box?.w ?? 0) / 2),
        cy: (box?.cy ?? row.cy),
        rowText: row.text,
      });
      if (!progress) {
        const pg = saneProgress(parseProgress(row.text));
        if (pg) progress = pg;
      }
      continue;
    }
    const pg = saneProgress(parseProgress(row.text));
    if (pg && !progress) progress = pg;
    if (options.length === 0) questionParts.push(row.text);
    else leftovers.push({ text: row.text, y2: row.y2 });
  }
  // 选项必须**左对齐成列**：真选择题的 A/B/C/D 圆标在同一列，
  // 而实测 BA 任務面板的假选项一个在 x1313、一个在 x1755（相差 442px）——
  // 那不是选项，是被 OCR 拆开的页面文字。少于 2 个对齐的就不算选项。
  const suspected = options.slice();
  let aligned = [];
  if (options.length >= 2) {
    let best = [];
    for (const o of options) {
      const group = options.filter((p) => Math.abs(p.x - o.x) <= 40);
      if (group.length > best.length) best = group;
    }
    aligned = best.length >= 2 ? best : [];
  }
  const lastBottom = rows.length ? rows[rows.length - 1].y2 : 0;
  const truncated = Boolean(frameH && lastBottom >= frameH - Math.max(6, frameH * 0.004));
  return {
    question: questionParts.join(' ').trim().slice(0, 400),
    options: aligned,
    suspectedOptions: aligned.length ? undefined : suspected.slice(0, 4),
    progress,
    truncated,
    leftovers: leftovers.slice(0, 6),
    rows: rows.length,
    lineCount: lines.length,
    // 只拆出 1 个"选项"、或几个"选项"根本不在同一列 → 多半不是选择题页
    lowConfidence: aligned.length === 0 && suspected.length > 0,
    hint: aligned.length === 0
      ? (suspected.length
        ? `认到 ${suspected.length} 个像圆标的行，但它们没有左对齐成列 → 这多半不是选择题页（suspectedOptions 里是原文，别当题目用）`
        : '没找到 A/B/C/D 圆标：这一屏可能不是选择题（或圆标是图片、OCR 读不出）→ 用 phone_shots 拼图看一眼')
      : undefined,
  };
}

/** 结构化读屏（D3）：整屏/区域 OCR → 题面、选项（带可点坐标）、进度、是否被裁。 */
export async function structuredRead(adb, serial, opts = {}) {
  const t0 = Date.now();
  const shot = await ocrScreenshot(adb, serial, {
    region: opts.region,
    crop: opts.crop,
    scale: opts.scale ?? 1,
    lang: opts.lang,
  });
  if (!shot.ok) return { ok: false, ms: Date.now() - t0, err: shot.err, secure: shot.secure };
  const parsed = parseChoiceBlock(shot.lines, { frameH: shot.frame?.h ?? 0 });
  return {
    ok: true,
    ...parsed,
    lines: shot.lines.length,
    frame: shot.frame,
    crop: shot.crop,
    scale: shot.scale,
    ms: Date.now() - t0,
    note: parsed.truncated
      ? '最后一行的底部已经贴到画面边缘：下面可能还有选项没读到（缩小字体/滚动或先看拼图）'
      : undefined,
  };
}

/**
 * 判定这一屏该怎么读：结构（无障碍树）还是 OCR？还是只能结构（敏感页）？
 */
export function decideMode({ nodes = [], secure = false, frameW = 1080, frameH = 2400 } = {}) {
  const area = Math.max(1, frameW * frameH);
  const withText = nodes.filter((n) => n && n.text && String(n.text).trim());
  const clickable = nodes.filter((n) => n && n.clickable);
  const biggest = nodes.reduce((m, n) => Math.max(m, ((n.w || 0) * (n.h || 0)) / area), 0);
  const cls = [...new Set(nodes.map((n) => String(n.className || '')))];
  const canvas = cls.some((c) => /WebView|Unity|SurfaceView|GLSurface|Cocos/i.test(c));
  const signals = { nodes: nodes.length, textNodes: withText.length, clickable: clickable.length, biggestRatio: Math.round(biggest * 100) / 100, canvas };
  if (secure) return { mode: 'structure-only', signals, reason: '这一页截不到图（FLAG_SECURE），OCR 用不了，只能读结构' };
  if (canvas && nodes.length <= 12) return { mode: 'ocr', signals, reason: '是画布（WebView/Unity），无障碍树几乎没节点' };
  // 注意：根节点本来就铺满全屏，所以"最大节点很大"必须配上"树很薄"才说明是画布
  if (biggest > 0.85 && nodes.length <= 8) return { mode: 'ocr', signals, reason: '最大节点铺满 85% 屏幕且树很薄，树里没有可用的细粒度信息' };
  if (withText.length >= 8 && clickable.length >= 3) return { mode: 'structure', signals, reason: '树里有文字也有可点节点，直接读比 OCR 快且准' };
  if (nodes.length === 0) return { mode: 'ocr', signals, reason: '树是空的' };
  return { mode: 'ocr', signals, reason: '树太薄（节点/文字/可点都少），靠 OCR' };
}

export { choice, findNodes, parseUi, resolveClickTarget, stripSpace, summarizeUi, sleep };