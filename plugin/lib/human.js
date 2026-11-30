/**
 * human.js — 拟人化动作生成。
 *
 * 目标不是"骗过风控"这种不可证的主张，而是把机器特征抹平到与真人无法区分的程度：
 *   - 动作之间不是等间隔的固定延时；
 *   - 点击不总是落在控件正中（真人会偏十几到几十像素）；
 *   - 滑动不是一条匀速直线，而是带弧度的加速—减速轨迹；
 *   - 输入不是一口气灌进去，而是分块、带停顿。
 *
 * 一切随机都走同一个 `rng(seed)`：需要可复现时给 seed，平时给 null。
 */

/** 最小可用 PRNG（mulberry32）；seed=null 时用时间随机。 */
export function rng(seed) {
  let a = Number.isFinite(seed) ? seed >>> 0 : (Date.now() ^ (Math.random() * 0xffffffff)) >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randInt(next, min, max) {
  const lo = Math.ceil(Math.min(min, max));
  const hi = Math.floor(Math.max(min, max));
  return lo + Math.floor(next() * (hi - lo + 1));
}

export function choice(next, list) {
  return list[Math.floor(next() * list.length) % list.length];
}

/**
 * 动作前的停顿（毫秒）。
 * @param {boolean} human
 * @param {{minMs?: number, maxMs?: number}} [opts]
 * @param {Function} [next]
 */
export function delayMs(human, opts = {}, next = Math.random) {
  if (!human) return 0;
  const min = opts.minMs ?? 120;
  const max = opts.maxMs ?? 450;
  // 偶发一个长停顿，模拟"人在看屏幕"
  const extra = next() < 0.18 ? randInt(next, 300, 900) : 0;
  return randInt(next, min, max) + extra;
}

/**
 * 在控件矩形内取一个点。
 * - 拟人：落在内缩 22% 的区域里随机偏移，避免每次都正中；
 * - 非拟人：正中，最多 ±jitter 像素。
 * @param {{x1:number,y1:number,x2:number,y2:number}} box
 * @param {boolean} human
 * @param {number} jitterPx
 * @param {Function} next
 * @returns {{x: number, y: number}}
 */
export function offsetInBox(box, human, jitterPx = 6, next = Math.random) {
  const cx = Math.round((box.x1 + box.x2) / 2);
  const cy = Math.round((box.y1 + box.y2) / 2);
  const w = Math.max(1, box.x2 - box.x1);
  const h = Math.max(1, box.y2 - box.y1);
  if (!human) {
    return {
      x: cx + randInt(next, -jitterPx, jitterPx),
      y: cy + randInt(next, -jitterPx, jitterPx),
    };
  }
  const insetX = Math.round(w * 0.22);
  const insetY = Math.round(h * 0.22);
  const loX = Math.min(cx, box.x1 + insetX);
  const hiX = Math.max(cx, box.x2 - insetX);
  const loY = Math.min(cy, box.y1 + insetY);
  const hiY = Math.max(cy, box.y2 - insetY);
  return { x: randInt(next, loX, hiX), y: randInt(next, loY, hiY) };
}

/**
 * 二次贝塞尔采样（用于曲线滑动）。
 * @param {{x:number,y:number}} p0
 * @param {{x:number,y:number}} p2
 * @param {number} bend 侧向偏移像素（正负决定弯曲方向）
 * @param {number} steps
 * @returns {Array<{x:number,y:number}>}
 */
export function bezier(p0, p2, bend, steps) {
  const mx = (p0.x + p2.x) / 2;
  const my = (p0.y + p2.y) / 2;
  const dx = p2.x - p0.x;
  const dy = p2.y - p0.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const ctrl = { x: mx + nx * bend, y: my + ny * bend };
  const pts = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const a = (1 - t) * (1 - t);
    const b = 2 * (1 - t) * t;
    const c = t * t;
    pts.push({
      x: Math.round(a * p0.x + b * ctrl.x + c * p2.x),
      y: Math.round(a * p0.y + b * ctrl.y + c * p2.y),
    });
  }
  return pts;
}

/**
 * 把一条曲线切成若干段 `input swipe`，每段时长按缓动分配（起手慢、中段快、收尾慢）。
 * @param {boolean} human
 * @param {{fromX:number,fromY:number,toX:number,toY:number,durationMs:number}} swipe
 * @param {Function} next
 * @returns {{segments: Array<{x1:number,y1:number,x2:number,y2:number,ms:number}>, path: Array<{x:number,y:number}>}}
 */
export function swipeSegments(human, swipe, next = Math.random) {
  const { fromX, fromY, toX, toY } = swipe;
  const total = Math.max(80, swipe.durationMs || 260);
  if (!human) {
    return { segments: [{ x1: fromX, y1: fromY, x2: toX, y2: toY, ms: total }], path: [] };
  }
  const steps = randInt(next, 3, 5);
  const bend = randInt(next, 18, 60) * (next() < 0.5 ? -1 : 1);
  const path = bezier({ x: fromX, y: fromY }, { x: toX, y: toY }, bend, steps);
  // 缓动权重：两端大、中间小，总和=total
  const weights = path.slice(1).map((_, i) => {
    const t = (i + 0.5) / (path.length - 1);
    return 0.55 + 0.9 * Math.sin(Math.PI * t) ** 2;
  });
  const sum = weights.reduce((s, v) => s + v, 0) || 1;
  const segments = [];
  for (let i = 1; i < path.length; i += 1) {
    segments.push({
      x1: path[i - 1].x,
      y1: path[i - 1].y,
      x2: path[i].x,
      y2: path[i].y,
      ms: Math.max(40, Math.round((total * weights[i - 1]) / sum)),
    });
  }
  return { segments, path };
}

/**
 * 把待输入文本切成块（拟人时分块、带停顿；否则整块）。
 * @param {string} text
 * @param {boolean} human
 * @param {Function} next
 * @returns {string[]}
 */
export function typeChunks(text, human, next = Math.random) {
  if (!human) return [text];
  const out = [];
  let i = 0;
  while (i < text.length) {
    const n = randInt(next, 1, 4);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out.length > 0 ? out : [text];
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}