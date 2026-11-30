/**
 * landscape-proof.mjs — 横屏下按"截图帧坐标"点中目标（验收项）
 * 步骤：wm user-rotation lock 1 → 打开设置（允许横屏的 app）→ 读 frame/rotation
 *       → 截图 + OCR → phone_find 风格：找一个中文文本 → 用帧坐标点它 → verify 三态
 *       → 还原 wm user-rotation free
 */
import { findAdbAsync, shell } from '../lib/adb.js';
import * as D from '../lib/device.js';

const adb = await findAdbAsync();
const serial = process.argv[2] ?? '23cddc72';
const run = async (cmd, ms = 20000) => (await shell(adb, serial, cmd, { timeoutMs: ms })).stdout ?? '';

console.log('--- 锁横屏 ---');
console.log(await run('wm user-rotation lock 1'));

console.log('--- 打开设置（横屏可用） ---');
console.log(await run('am start -n com.android.settings/.MainSettings'));
await D.sleep(2500);

const st = await D.deviceState(adb, serial);
console.log(`frame=${st.frame} rotation=${st.rotation} natural=${st.naturalSize} top=${st.topActivity?.activity ?? st.topActivity}`);

const fi = await D.frameInfo(adb, serial, { refresh: true });
console.log('frameInfo:', JSON.stringify({ frame: fi.frame, rotation: fi.rotation, natural: fi.natural, source: fi.source }));

const shot = await D.screenshotPng(adb, serial);
console.log('screenshot:', shot.ok, shot.buf?.length, 'bytes');
if (shot.ok) (await import('node:fs')).writeFileSync('D:/deepseek/project/_landscape.png', shot.buf);

const ocr = await D.ocrPng(shot.buf, { lang: 'zh-Hans' });
console.log('OCR 行数:', ocr.lineCount, 'ms:', ocr.ocrMs);
const lines = (ocr.lines ?? []).filter((l) => l.y > 60 && [...String(l.text)].some((c) => /[\u4e00-\u9fa5]/.test(c)));
console.log('中文候选（前 6）:', lines.slice(0, 6).map((l) => `「${l.text}」@(${l.x},${l.y})`).join(' / '));

// 在帧坐标里点中第一条中文文本
let tapped = null;
for (const cand of lines.slice(0, 4)) {
  const needle = String(cand.text).replace(/\s+/g, '').slice(0, 4);
  const f = await D.findText(adb, serial, { text: needle, tap: true, verify: true });
  console.log(`findText「${needle}」→ ok=${f.ok} 命中=${f.matchCount} box=${JSON.stringify(f.box)} tap=${JSON.stringify(f.tap?.ok)} changed=${f.tap?.changed} verified=${f.tap?.hitVerified}`);
  tapped = { needle, f };
  if (f.ok && f.tap?.ok) break;
}

console.log('--- 还原旋转 ---');
console.log(await run('wm user-rotation free'));
await D.sleep(1200);
const after = await D.deviceState(adb, serial);
console.log(`还原后 frame=${after.frame} rotation=${after.rotation}`);
console.log(await run('am start -n tv.danmaku.bili/.MainActivityV2', 15000));