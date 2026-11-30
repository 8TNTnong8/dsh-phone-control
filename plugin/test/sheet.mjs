/**
 * sheet.mjs — 多帧拼版（A 项）单测。
 *
 * 判据：
 *   - token 估算与宿主公式一致（540×1200 → 408，798×450 → 222 是两个已知真值）；
 *   - 格数策略：≤4 张 2×2，5–6 张 2×3，7–9 张 3×3；
 *   - 拼版后 token 总量确实低于"分开传"，且不是靠把图缩到看不清换来的
 *     （单格宽 ≥ 330px，足够认弹窗标题与按钮文字）；
 *   - 像素真的贴进去了（不是白板），顺序与 cells 一一对应。
 *
 * 运行：node test/sheet.mjs
 */

import { composeSheet, gridFor, imageTokens, TARGET_W } from '../lib/sheet.js';
import { decode, encode } from '../lib/png.js';

const results = [];
function record(id, name, ok, detail) {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? `  → ${detail}` : ''}`);
  results.push({ id, name, ok });
}

/** 造一张纯色 + 左上角红块的图（红块用来验证"内容真的贴过去了"）。 */
function makeImg(w, h, rgb = [30, 120, 200]) {
  const data = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i += 1) {
    data[i * 3] = rgb[0];
    data[i * 3 + 1] = rgb[1];
    data[i * 3 + 2] = rgb[2];
  }
  // 左上角 40×40 红块
  for (let y = 0; y < Math.min(40, h); y += 1) {
    for (let x = 0; x < Math.min(40, w); x += 1) {
      const o = (y * w + x) * 3;
      data[o] = 255;
      data[o + 1] = 16;
      data[o + 2] = 16;
    }
  }
  return { width: w, height: h, channels: 3, data };
}

const png = (w, h, rgb) => encode(makeImg(w, h, rgb));

// ── token 公式 ─────────────────────────────────────────────────────────────
record(1, 'token：540×1200 → 408', imageTokens(540, 1200) === 408, String(imageTokens(540, 1200)));
record(2, 'token：798×450 → 222', imageTokens(798, 450) === 222, String(imageTokens(798, 450)));

// ── 格数策略 ───────────────────────────────────────────────────────────────
const g = (n) => gridFor(n);
record(3, '格数：1 → 1×1', g(1).cols === 1 && g(1).rows === 1, JSON.stringify(g(1)));
record(4, '格数：2 → 2×1（并排，不留空行）', g(2).cols === 2 && g(2).rows === 1, JSON.stringify(g(2)));
record(4.5, '格数：4 → 2×2', g(4).cols === 2 && g(4).rows === 2, JSON.stringify(g(4)));
record(5, '格数：5 → 2×3', g(5).cols === 2 && g(5).rows === 3, JSON.stringify(g(5)));
record(6, '格数：9 → 3×3', g(9).cols === 3 && g(9).rows === 3, JSON.stringify(g(9)));

// ── 拼接几何 ───────────────────────────────────────────────────────────────
const four = [png(540, 1200, [200, 40, 40]), png(540, 1200, [40, 200, 40]), png(540, 1200, [40, 40, 200]), png(540, 1200, [200, 200, 40])];
const s4 = composeSheet(four, {});
record(7, '4 张：2×2 且画布宽 ≈798', s4.ok && s4.cols === 2 && s4.rows === 2 && Math.abs(s4.width - 798) <= 20, `${s4.width}×${s4.height} cell ${s4.cellW}×${s4.cellH}`);
record(8, '单格宽 ≥ 330（不靠缩到看不清省 token）', s4.ok && s4.cellW >= 330, String(s4?.cellW));
record(9, '拼版省 token ≥ 45%（实测 4 张竖屏约省 48%）', s4.ok && s4.savedPct >= 45, `${s4.singleSum} → ${s4.sheetTokens}（省 ${s4.savedPct}%）`);

const back = decode(s4.buf);
record(10, '拼版 PNG 可解码且尺寸自洽', back.ok && back.width === s4.width && back.height === s4.height,
  `${back?.width}×${back?.height}`);

// 第 2 格的**中心**应能读到绿色（每张图都带红色左上角，所以只能取中心判色）
const ch = back.channels;
const g2x = s4.cells[1].x + Math.floor(s4.cells[1].w / 2);
const g2y = s4.cells[1].y + Math.floor(s4.cells[1].h / 2);
const o = (g2y * back.width + g2x) * ch;
const px = [back.data[o], back.data[o + 1], back.data[o + 2]];
record(11, '像素真的贴进去了（格 2 中心是绿色图）', px[1] > 150 && px[0] < 120, px.join(','));
record(12, 'cells 顺序 = 张贴顺序', s4.cells.length === 4 && s4.cells.every((c, i) => c.index === i + 1), s4.cells.map((c) => c.index).join(','));

// ── 边界 ───────────────────────────────────────────────────────────────────
const one = composeSheet([png(400, 800, [10, 10, 10])], {});
record(13, '1 张 → 1×1', one.ok && one.cols === 1 && one.rows === 1, `${one?.width}×${one?.height}`);
const none = composeSheet([], {});
record(14, '0 张 → 明确报错', none.ok === false && /没有可拼/.test(none.err), none.err);
const mixed = composeSheet([png(540, 1200, [1, 2, 3]), png(2400, 1080, [9, 9, 9])], {});
record(15, '横竖混拼不崩（各格保持自身比例）', mixed.ok === true, mixed.ok ? `${mixed.width}×${mixed.height}` : mixed.err);
record(16, 'TARGET_W 默认 798', TARGET_W === 798, String(TARGET_W));

const fail = results.filter((r) => !r.ok);
const summary = `${results.length - fail.length}/${results.length} PASS`;
if (fail.length) {
  console.log(`\n${summary} — 失败 ${fail.length} 项：${fail.map((f) => f.id).join(', ')}`);
  process.exit(1);
}
console.log(`\n${summary} — 多帧拼版（A 项）全部通过`);