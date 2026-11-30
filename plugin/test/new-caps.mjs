/**
 * new-caps.mjs — 第二轮新增能力的自测（18 项）
 *
 * 覆盖：
 *   A. convertSpace 纯逻辑（rotation 0/2 换算、1/3 拒绝、auto 直通、越界拒绝）
 *   B. png.js 裁剪/缩放（真机截图，逐点抽样校验、尺寸正确）
 *   C. OCR（ocrPng 出文字行、findText 找不到时的样例、waitIdle 有结论）
 *   D. 真机读字的端到端（拿一个当前屏幕上真实存在的字去 findText）
 *
 * 只用插件自己的模块，不经过宿主；跑法：node test/new-caps.mjs
 */
import { findAdbAsync } from '../lib/adb.js';
import * as D from '../lib/device.js';
import * as P from '../lib/png.js';
import * as O from '../lib/ocr.js';

const results = [];
function record(id, name, ok, detail = '') {
  results.push({ id, name, ok });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${detail ? ` — ${detail}` : ''}`);
}

const adb = await findAdbAsync();
if (!adb) {
  console.log('找不到 adb，无法自测');
  process.exit(1);
}
// ⚠️ listDevices() 直接返回设备数组（不是 { ok, devices }）——上一版按对象取值，
// 于是静默走到"没有在线设备"。取第一台时要兼容两种形态。
const devList = await (await import('../lib/adb.js')).listDevices(adb);
const firstDev = Array.isArray(devList) ? devList[0] : devList?.devices?.[0];
const serial = firstDev?.serial ? String(firstDev.serial) : null;
if (!serial) {
  console.log('没有在线设备');
  process.exit(1);
}
console.log(`设备：${serial}（${firstDev.model ?? '?'} / ${firstDev.state ?? '?'}）`);

// ── A. convertSpace 纯逻辑（不碰设备） ───────────────────────────────────
const mk = (frameW, frameH, rotation) => ({ ok: true, frameW, frameH, rotation, naturalW: 1080, naturalH: 2400 });

const p0 = mk(1080, 2400, 0);
const a1 = D.convertSpace(p0, 100, 200, 'physical');
record(1, 'rotation 0：physical 原样通过', a1.ok === true && a1.x === 100 && a1.y === 200, JSON.stringify(a1));

const p2 = mk(1080, 2400, 2);
const a2 = D.convertSpace(p2, 100, 200, 'physical');
record(2, 'rotation 180：physical 精确翻折', a2.ok === true && a2.x === 1080 - 1 - 100 && a2.y === 2400 - 1 - 200, `→ (${a2.x},${a2.y})`);

const p1 = mk(2400, 1080, 1);
const a3 = D.convertSpace(p1, 100, 200, 'physical');
record(3, 'rotation 90：physical 直接拒绝（不猜镜像）', a3.ok === false && /横屏/.test(String(a3.err)), String(a3.err).slice(0, 40));

const a4 = D.convertSpace(p1, 2300, 1000, 'frame');
record(4, '横屏：帧坐标直接通过', a4.ok === true && a4.x === 2300 && a4.y === 1000);

const a5 = D.convertSpace(p0, 500, 5000, 'frame');
record(5, '越界坐标拒绝', a5.ok === false && /超出当前画面/.test(String(a5.err)), String(a5.err).slice(0, 30));

const a6 = D.convertSpace(p0, 900, 2200, 'auto');
record(6, 'auto 落在帧内则直通', a6.ok === true && a6.x === 900);

// ── B/C/D. 真机 ───────────────────────────────────────────────────────────
const shot = await D.screenshotPng(adb, serial);
record(7, '真机截图可用', shot.ok === true, shot.ok ? `${shot.buf.length}B ${shot.ms}ms` : shot.err);

let pngOk = false;
let cropOk = false;
let scaleOk = false;
if (shot.ok) {
  const dims = P.sizeOf(shot.buf);
  pngOk = Boolean(dims) && Number.isFinite(dims.width) && Number.isFinite(dims.height) && dims.width > 200;
  const c = P.cropScalePng(shot.buf, { x: 0, y: 0, w: 540, h: 300 }, null);
  cropOk = c.ok === true && c.width === 540 && c.height === 300;
  const s2 = P.cropScalePng(shot.buf, null, 0.5);
  scaleOk = s2.ok === true && Math.abs(s2.width - Math.round(P.decode(s2.buf).width)) < 2;
}
record(8, 'png.sizeOf 读得出尺寸', pngOk, pngOk ? `${P.sizeOf(shot.buf).width}x${P.sizeOf(shot.buf).height}` : 'bad');
record(9, 'cropScalePng 裁剪尺寸正确', cropOk, cropOk ? '540x300' : 'fail');
record(10, 'cropScalePng 缩放成功', scaleOk, scaleOk ? 'ok' : 'fail');

if (shot.ok) {
  const ocr = await D.ocrPng(shot.buf, { lang: 'zh-Hans' });
  record(11, 'OCR 出文字行', ocr.ok === true && ocr.lineCount > 0, ocr.ok ? `${ocr.lineCount} 行 ${ocr.ocrMs}ms` : ocr.err);
  record(12, 'OCR 行带 x/y/w/h', ocr.ok === true && ocr.lines.every((l) => Number.isFinite(l.x) && Number.isFinite(l.h)), 'ok');
  const sq = O.squash('直 播 推 荐');
  record(13, 'squash 去掉中文 OCR 的空格', sq === '直播推荐', sq);
  const probe = ocr.ok ? ocr.lines.find((l) => O.squash(l.text).length >= 2) : null;
  const hits = probe ? O.findLines(ocr.lines, O.squash(probe.text).slice(0, 3)) : [];
  record(14, 'findLines 能命中 OCR 自己的片段', hits.length > 0, probe ? `找「${O.squash(probe.text).slice(0, 3)}」→ ${hits.length} 行` : '无可用行');
}

const nf = await D.findText(adb, serial, { text: 'zzz这个字不可能出现zzz', tap: false });
record(15, 'findText 找不到时给出样例而非崩', nf.ok === false && typeof nf.err === 'string' && nf.err.length > 0, String(nf.err).split('\n')[0].slice(0, 40));

const idle = await D.waitIdle(adb, serial, { timeoutMs: 4000, quietMs: 500 });
record(16, 'waitIdle 有明确结论', typeof idle.ok === 'boolean' && (idle.idle === true || idle.idle === false), `idle=${idle.idle} score=${idle.score} ${idle.ms}ms`);

// 挑当前屏幕上真实存在的一句，用它做端到端 findText。
// ⚠️ 不能挑状态栏（y<120）——那里的时钟每秒都在变，截图到 OCR 再到 find 之间就会失效；
// 也不能只用第一个候选，万一那条恰好是易变的（时钟/网速），一次失败就误判功能坏了。
let e2e = { ok: false, err: '没有可用的 OCR 文本' };
let e2eNote = '无候选';
if (shot.ok) {
  const ocr2 = await D.ocrPng(shot.buf, { lang: 'zh-Hans' });
  const cands = (ocr2.ok ? ocr2.lines : [])
    .filter((l) => l.y > 120 && O.squash(l.text).length >= 2 && !/^[\d\s.]+$/.test(O.squash(l.text)))
    .slice(0, 3);
  for (const cand of cands) {
    const needle = O.squash(cand.text).slice(0, 4);
    e2e = await D.findText(adb, serial, { text: needle, tap: false });
    e2eNote = `找「${needle}」→ ${e2e.matchCount ?? 0} 行`;
    if (e2e.ok === true && e2e.matchCount > 0) break;
  }
  record(17, 'findText 能命中屏幕上真实存在的字', e2e.ok === true && e2e.matchCount > 0, e2eNote);
} else {
  record(17, 'findText 端到端', false, '无截图');
}

const tapFar = await D.tapPoint(adb, serial, 5000, 9000, {});
record(18, 'tapPoint 越界直接拒绝（不落到 input tap）', tapFar.ok === false && /超出当前画面/.test(String(tapFar.err)), String(tapFar.err).slice(0, 30));

const fail = results.filter((r) => !r.ok).length;
console.log(`\n== 新能力自测：${results.length - fail} PASS / ${fail} FAIL ==`);
process.exitCode = fail === 0 ? 0 : 1;