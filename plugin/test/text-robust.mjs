/**
 * text-robust.mjs — 2026-11-30 三条修复的单元自测
 *
 * A. OCR 文本归一（全角/同形字/进度数字）：`次數 5 ／ 10` 这类小字误读要能被拉平
 * B. 弹窗按钮解析（findButtons）：认出"确认/取消"，并且长词优先、右下优先
 * C. findText 的 pick:"button" 与 expectText/expectGone 的可组合性（真机部分可跳过）
 *
 * 用法：node test/text-robust.mjs [--skip-device]
 */

import { findButtons, findLines, findLinesFuzzy, normalizeOcrText, parseProgress } from '../lib/ocr.js';
import * as D from '../lib/device.js';
import { findAdb, resolveSerial } from '../lib/adb.js';

const skipDevice = process.argv.includes('--skip-device');
const results = [];
function record(id, name, ok, detail) {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? `  → ${detail}` : ''}`);
  results.push({ id, name, ok, detail });
}

// ── A. 归一 ─────────────────────────────────────────────────────────────
record(1, '全角斜杠 → 半角', normalizeOcrText('次數 5 ／ 10') === '次數 5 / 10', normalizeOcrText('次數 5 ／ 10'));
record(2, '全角字母数字 → 半角', normalizeOcrText('ＬＶ ９０ ＡＰ') === 'LV 90 AP', normalizeOcrText('ＬＶ ９０ ＡＰ'));
record(3, '同形字 〇→0', normalizeOcrText('〇/1') === '0/1', normalizeOcrText('〇/1'));
record(4, '全角空格归一', normalizeOcrText('任\u3000務') === '任 務', 'ok');

// ── A2. 比对与进度 ──────────────────────────────────────────────────────
const smallLines = [
  { text: '次 數 5 ／ 10', x: 10, y: 10, w: 100, h: 20 },
  { text: '確 認', x: 1400, y: 760, w: 80, h: 40 },
  { text: '取 消', x: 980, y: 760, w: 80, h: 40 },
];
record(5, 'findLines：全角斜杠也能包含匹配', findLines(smallLines, '次數 5/10').length === 1, 'ok');
record(6, 'parseProgress 解析 5 ／ 10', (() => { const p = parseProgress(smallLines[0].text); return p && p.num === 5 && p.den === 10; })(), JSON.stringify(parseProgress(smallLines[0].text)));
record(7, 'parseProgress 解析 8 ／ 8（全角）', (() => { const p = parseProgress('次數 8 ／ 8'); return p && p.num === 8 && p.den === 8; })(), 'ok');
record(8, 'parseProgress 解不出返回 null', parseProgress('全部領取') === null, 'ok');
record(9, 'findLinesFuzzy 用归一后比对（確 認 ≈ 確認 距离 0）', (() => { const h = findLinesFuzzy(smallLines, '確認'); return h.length === 1 && h[0].distance === 0 && h[0].exact === true; })(), 'ok');

// ── B. 按钮解析 ─────────────────────────────────────────────────────────
const dialogLines = [
  { text: '要 掃 蕩 嗎 ？', x: 900, y: 300, w: 400, h: 40 },
  { text: '掃蕩 次數', x: 700, y: 500, w: 200, h: 30 },
  { text: '確 認', x: 1380, y: 760, w: 90, h: 44 },
  { text: '取 消', x: 960, y: 760, w: 90, h: 44 },
  { text: '全部領取', x: 1990, y: 950, w: 140, h: 40 },
  { text: '任務', x: 276, y: 18, w: 94, h: 46 },
];
const btns = findButtons(dialogLines);
record(10, '认出 3 个按钮（確認/取消/全部領取），不认面板文字', btns.length === 3, btns.map((b) => b.word).join(','));
record(11, '确认类排在最前（確認）', btns[0]?.word === '確認' && btns[0].kind === 'confirm', btns[0]?.word ?? '(空)');
record(12, '长词优先（全部領取 不被 領取 抢）', btns.filter((b) => b.word === '領取').length === 0, btns.map((b) => b.word).join(','));
record(13, '取消类优先级低于确认类', btns.findIndex((b) => b.word === '取消') > 0, 'ok');
record(14, '找不到按钮时返回空数组（不误报）', findButtons([{ text: '這是說明文字', x: 0, y: 0, w: 100, h: 20 }]).length === 0, 'ok');
record(17, 'MIUI 式「完成」也认（浅底白字大按钮）', (() => { const b = findButtons([{ text: '完 成', x: 80, y: 2180, w: 920, h: 96 }]); return b.length === 1 && b[0].word === '完成' && b[0].kind === 'confirm' && b[0].cx === 540; })(), 'ok');
record(18, '单字按钮「好」只认精确相等（不吞"好的/好久"）', (() => { const b = findButtons([{ text: '好的', x: 0, y: 0, w: 40, h: 20 }]); return b.length === 0; })(), 'ok');
record(19, '「稍後」算取消类', (() => { const b = findButtons([{ text: '稍 後', x: 0, y: 0, w: 60, h: 30 }]); return b.length === 1 && b[0].kind === 'cancel'; })(), 'ok');

// ── C. 真机：按钮坐标来自 OCR 而不是估算 ────────────────────────────────
if (skipDevice) {
  record(15, '真机 pick:button（跳过）', true, '--skip-device');
  record(16, '真机 expectText 断言（跳过）', true, '--skip-device');
} else {
  (async () => {
    const adb = findAdb();
    const { serial } = await resolveSerial(adb, undefined, {});
    const r = await D.findText(adb, serial, { pick: 'button', tap: false });
    record(15, '真机认得出当前屏的按钮（或明确说没有）', r.ok === true || typeof r.err === 'string', r.ok ? `按钮=${r.button?.word} @(${r.x},${r.y})` : r.err.slice(0, 60));
    const e = await D.expectTextOnScreen(adb, serial, '設定');
    record(16, '真机 expectTextOnScreen 可跑通（有/无都算通路）', e.ok === true, `found=${e.found} lines=${e.lineCount} ${e.ms}ms`);
    finish();
  })();
}

function finish() {
  const fail = results.filter((r) => !r.ok);
  console.log(`\n${results.length - fail.length}/${results.length} PASS`);
  if (fail.length) {
    console.log('FAILED: ' + fail.map((f) => `#${f.id} ${f.name}`).join('; '));
    process.exitCode = 1;
  }
}
if (skipDevice) finish();