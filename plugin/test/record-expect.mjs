/**
 * record-expect.mjs — 新增两件事的自测：
 *   A. 容错匹配（中文 OCR 误读常态：決戰→法戰、活動→活勐）
 *   B. 录屏（screenrecord → pull）与"点击后断言"（截图+OCR）
 *
 * 用法：node test/record-expect.mjs [--skip-device]
 */

import { findLinesFuzzy, levenshtein } from '../lib/ocr.js';
import * as D from '../lib/device.js';
import { findAdb, resolveSerial } from '../lib/adb.js';

const skipDevice = process.argv.includes('--skip-device');
const results = [];
function record(id, name, ok, detail) {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? `  → ${detail}` : ''}`);
  results.push({ id, name, ok, detail });
}

// ── A. 容错匹配 ─────────────────────────────────────────────────────────
record(1, '编辑距离：決戰/法戰 差 1 字', levenshtein('決戰', '法戰') === 1, String(levenshtein('決戰', '法戰')));
record(2, '编辑距离：空串 / 相同串', levenshtein('', 'abc') === 3 && levenshtein('abc', 'abc') === 0, 'ok');

const lines = [
  { text: '制約解除法戰', x: 0, y: 0, w: 10, h: 10 },
  { text: '活動期間 11-11 10:00～12-08 02:59', x: 0, y: 20, w: 10, h: 10 },
  { text: '全部領取', x: 0, y: 40, w: 10, h: 10 },
];
const misread = findLinesFuzzy(lines, '制約解除決戰');
record(3, '容错命中：制約解除決戰 ≈ 制約解除法戰', misread.length === 1 && misread[0].distance === 1, misread[0] ? `差 ${misread[0].distance}` : '未命中');
const exact = findLinesFuzzy(lines, '全部領取');
record(4, '包含匹配仍精确（distance 0）', exact.length === 1 && exact[0].exact === true && exact[0].distance === 0, 'ok');
record(5, '不相干的词不误报（招募）', findLinesFuzzy(lines, '招募').length === 0, 'ok');
record(6, '单字词不放宽（決 ≠ 法）', findLinesFuzzy(lines, '決').length === 0, 'ok');

// ── B. 真机：录屏 + 断言 ────────────────────────────────────────────────
if (skipDevice) {
  record(7, '真机录屏（跳过）', true, '--skip-device');
  record(8, '真机断言（跳过）', true, '--skip-device');
} else {
  const adb = findAdb();
  const serial = (await resolveSerial(adb, null)).serial;
  const st = await D.deviceState(adb, serial);
  try {
    // 设备层直测：锁屏/息屏时 phone_record 会拒绝，但 recordScreen 本身应该能录出内容
    const rec = await D.recordScreen(adb, serial, { seconds: 2 });
    const enough = rec.ok && rec.outBytes > 2000 && rec.seconds === 2;
    record(7, '录屏 2s：设备文件与本地 mp4 都有内容',
      enough,
      rec.ok ? `${(rec.outBytes / 1024).toFixed(0)}KB 设备 ${rec.bytes}B ${rec.ms}ms  locked=${st.locked === true}` : rec.err);
    if (!enough) throw new Error('录屏失败，跳过断言');
    const exp = await D.expectTextOnScreen(adb, serial, '設定');
    const anyLine = (exp.lineCount ?? 0) > 0;
    record(8, '断言能读到屏上文字（锁屏屏保也能 OCR）', exp.ok === true || anyLine,
      exp.found ? `命中「設定」${exp.ms}ms` : `无「設定」，OCR ${exp.lineCount} 行 ${exp.ms}ms（锁屏下正常）`);
  } catch (e) {
    if (!results.some((r) => r.id === 7)) record(7, '真机录屏', false, String(e?.message ?? e));
    record(8, '真机断言', false, String(e?.message ?? e));
  }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS${failed.length ? `  失败：${failed.map((r) => r.id).join(',')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;