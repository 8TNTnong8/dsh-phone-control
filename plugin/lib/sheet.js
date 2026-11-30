/**
 * sheet.js — 把多张截图拼成一张联系表（contact sheet），省 token。
 *
 * 为什么需要：
 *   一次操作常要"动作前 / 动作后 / 出错现场"三张图，分开传是 3 份图像 token。
 *   宿主对每张图按 42×42 的 token 格计费（tokens = rows×(cols+1)+2），单独一张
 *   540×1200 约 408 token；4 张 1632。
 *   **实测（竖屏 4 张 2×2，单格 390×867）：拼版 798×1752 = 842 token，省 48%**。
 *   注意别信"拼图能省 70%"这种说法：竖屏截图很高，2×2 画布也跟着很高，格子的
 *   额外开销没那么多可省；真正的收益来自"单格从 540 缩到 390 宽"（仍然可读）。
 *   token 估算函数 imageTokens() 给的就是这个口径，别在文档里另编一个数字。
 *
 * 几何约定：
 *   - 画布宽固定 TARGET_W（默认 798，和 dsh-see-now 的 runner 同口径：宽度方向
 *     对齐 42 的整数倍附近，面积最小、格数不浪费）；
 *   - 每格等宽，行高由第一张图的宽高比决定（竖屏截图通常 9:20）；超出格子的
 *     部分按比例缩放到格子内，留白补白色；
 *   - 格子按"左→右、上→下"顺序编号，与 text 里的 1..N 对应，不画字（无字体）。
 *
 * 不画字的理由：纯 JS 环境没有字体栅格化，画编号还要带位图字体；把编号写在
 * 文字里（"格 1 = 第 1 张"）成本为 0，也够用。
 */

import { decode, encode, scale } from './png.js';

/** 画布目标宽度（像素）。798 是"约 800 但不浪费格子"的常用值。 */
export const TARGET_W = 798;
/** 格间距（像素），白底。 */
const GAP = 6;

/**
 * 与宿主一致的图像 token 估算（patch 14px → 3:1 降采样 → 42px 一格）。
 * tokens = rows × (cols + 1) + 2；小于 544×544 的图按该面积计费（这里不做放大，
 * 只报"最低价"，避免误导）。
 */
export function imageTokens(width, height) {
  const pad = (px) => Math.ceil(px / 14) * 14;
  const cells = (padded) => Math.ceil(Math.floor(padded / 14) / 3);
  const rows = cells(pad(Math.max(1, Math.round(height))));
  const cols = cells(pad(Math.max(1, Math.round(width))));
  return rows * (cols + 1) + 2;
}

/**
 * 拼版格数 → [列, 行]。
 *
 * 2 张用 **2×1**（并排一行）：2×2 会空掉下半张画布，底部一大片白 → token 白白翻倍
 * （实测 798×1752 = 842 vs 798×879 = 422）。3 张只能 2×2（空一格），4 张 2×2，
 * 5–6 张 2×3，7–9 张 3×3。
 */
export function gridFor(count) {
  const n = Math.max(1, Math.min(9, Math.round(Number(count) || 1)));
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 2, rows: 3 };
  return { cols: 3, rows: 3 };
}

/** 宿主对单张图的 token 上限（超过会被按长宽比压回预算）。 */
export const IMAGE_TOKEN_CAP = 1024;

/** 把一张图缩放塞进 box（保持比例，居中），返回画好的画布与其在格内的位置。 */
function pasteInto(canvas, img, boxX, boxY, boxW, boxH, cells) {
  const imgAspect = img.width / img.height;
  const boxAspect = boxW / boxH;
  let w;
  let h;
  if (imgAspect > boxAspect) {
    w = boxW;
    h = Math.max(1, Math.round(boxW / imgAspect));
  } else {
    h = boxH;
    w = Math.max(1, Math.round(boxH * imgAspect));
  }
  const factor = w / img.width;
  const scaled = Math.abs(factor - 1) < 1e-6 ? img : scale(img, factor);
  const x0 = boxX + Math.floor((boxW - scaled.width) / 2);
  const y0 = boxY + Math.floor((boxH - scaled.height) / 2);
  const ch = canvas.channels;
  for (let y = 0; y < scaled.height; y += 1) {
    const dst = ((y0 + y) * canvas.width + x0) * ch;
    const srcLen = scaled.width * (scaled.channels === ch ? ch : scaled.channels);
    if (scaled.channels === ch) {
      scaled.data.copy(canvas.data, dst, y * srcLen, (y + 1) * srcLen);
    } else {
      // 少见：一张 RGB、一张 RGBA。逐像素补 alpha=255。
      for (let x = 0; x < scaled.width; x += 1) {
        const si = (y * scaled.width + x) * scaled.channels;
        const di = ((y0 + y) * canvas.width + (x0 + x)) * ch;
        for (let c = 0; c < ch; c += 1) {
          canvas.data[di + c] = c < scaled.channels ? scaled.data[si + c] : 255;
        }
      }
    }
  }
  cells.push({ x: x0, y: y0, w: scaled.width, h: scaled.height, box: { x: boxX, y: boxY, w: boxW, h: boxH } });
}

/**
 * 拼接：bufs 为 PNG Buffer 数组（1..9 张）。
 * @returns {{ok:true, buf, width, height, cols, rows, cellW, cellH, cellTokens, sheetTokens, savedPct, cells, ms}
 *          | {ok:false, err}}
 */
export function composeSheet(bufs, opts = {}) {
  const t0 = Date.now();
  const list = (bufs ?? []).filter((b) => b && b.length);
  if (list.length === 0) return { ok: false, err: '没有可拼的图片' };
  const targetW = Number(opts.width ?? TARGET_W) || TARGET_W;
  const { cols, rows } = gridFor(list.length);
  const first = decode(list[0]);
  if (!first.ok) return { ok: false, err: `第一张解码失败：${first.err}` };
  const aspect = first.width / first.height;
  const cellW = Math.max(1, Math.floor((targetW - GAP * (cols + 1)) / cols));
  const cellH = Math.max(1, Math.round(cellW / aspect));
  const width = cols * cellW + GAP * (cols + 1);
  const height = rows * cellH + GAP * (rows + 1);
  const channels = 3;
  const canvas = { width, height, channels, data: Buffer.alloc(width * height * channels, 255) };
  const cells = [];
  for (let i = 0; i < list.length; i += 1) {
    const img = i === 0 ? first : decode(list[i]);
    if (!img.ok) {
      cells.push({ index: i + 1, err: img.err });
      continue;
    }
    const r = i % cols;
    const c = Math.floor(i / cols);
    pasteInto(canvas, img, GAP + r * (cellW + GAP), GAP + c * (cellH + GAP), cellW, cellH, cells);
    cells[cells.length - 1].index = i + 1;
    cells[cells.length - 1].src = `${img.width}x${img.height}`;
  }
  const buf = encode(canvas);
  const cellTokens = imageTokens(cellW, cellH);
  // 分开传时每张都要按**原尺寸**计费，但宿主对单张有 1024 上限 —— 两边都报，
  // 省的那部分才不会被算虚（把 1080×2400 的 1568 当成实际付费是错的）。
  const singleRaw = list.length * imageTokens(first.width, first.height);
  const singleSum = list.length * Math.min(IMAGE_TOKEN_CAP, imageTokens(first.width, first.height));
  const sheetRaw = imageTokens(width, height);
  const sheetTokens = Math.min(IMAGE_TOKEN_CAP, sheetRaw);
  return {
    ok: true,
    buf,
    width,
    height,
    cols,
    rows,
    cellW,
    cellH,
    cellTokens,
    singleRaw,
    singleSum,
    sheetRaw,
    sheetTokens,
    savedPct: singleSum > 0 ? Math.round((1 - sheetTokens / singleSum) * 100) : 0,
    cells,
    ms: Date.now() - t0,
  };
}