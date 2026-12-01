/**
 * fastpath.mjs —— 第 1 批（D2）自测：裸帧 → 主机裁块 → PNG 这条快路径。
 *
 * 分两层：
 *   离线：`png.rgbaToRgb` 的裁剪/丢 alpha 数学必须逐像素对得上（不靠真机）；
 *   真机：`capturePng` 的两条路径（raw / png）尺寸一致、raw 确实更快（--skip-device 可跳过）。
 *
 * 运行：node test/fastpath.mjs [--skip-device]
 */
import assert from 'node:assert/strict';

import { findAdb, resolveSerial } from '../lib/adb.js';
import * as D from '../lib/device.js';
import * as PNG from '../lib/png.js';

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  ✘ ${name}\n      ${String(e.message).split('\n')[0]}`);
  }
};
const ta = async (name, fn) => {
  try {
    await fn();
    pass += 1;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  ✘ ${name}\n      ${String(e.message).split('\n')[0]}`);
  }
};

console.log('【1】rgbaToRgb 的数学（离线）');
// 4×3 的 RGBA 图：R 通道放 x 坐标、G 放 y 坐标、B 放 200+x、alpha 全 9（应当被丢掉）
const W = 4;
const H = 3;
const rgba = Buffer.alloc(W * H * 4);
for (let y = 0; y < H; y += 1) {
  for (let x = 0; x < W; x += 1) {
    const i = (y * W + x) * 4;
    rgba[i] = x;
    rgba[i + 1] = y;
    rgba[i + 2] = 200 + x;
    rgba[i + 3] = 9;
  }
}
const src = { width: W, height: H, data: rgba };

t('整帧：通道 3、尺寸不变、alpha 丢弃', () => {
  const img = PNG.rgbaToRgb(src);
  assert.equal(img.width, W);
  assert.equal(img.height, H);
  assert.equal(img.channels, 3);
  assert.equal(img.data.length, W * H * 3);
  assert.deepEqual([...img.data.subarray(0, 3)], [0, 0, 200]); // 左上像素
  assert.deepEqual([...img.data.subarray((2 * W + 3) * 3, (2 * W + 3) * 3 + 3)], [3, 2, 203]);
});

t('裁剪块：内容与源一一对应', () => {
  const img = PNG.rgbaToRgb(src, { x: 1, y: 1, w: 2, h: 2 });
  assert.equal(img.width, 2);
  assert.equal(img.height, 2);
  // 左上 = 源 (1,1)，右下 = 源 (2,2)
  assert.deepEqual([...img.data.subarray(0, 3)], [1, 1, 201]);
  assert.deepEqual([...img.data.subarray(3 * 3, 3 * 3 + 3)], [2, 2, 202]);
});

t('越界裁剪自动夹紧（不越读、不崩）', () => {
  const img = PNG.rgbaToRgb(src, { x: 2, y: 1, w: 100, h: 100 });
  assert.equal(img.width, 2); // x=2 只剩 2 列
  assert.equal(img.height, 2); // y=1 只剩 2 行
});

t('编码→解码 往返一致（RGB）', () => {
  const img = PNG.rgbaToRgb(src, { x: 1, y: 0, w: 2, h: 2 });
  const back = PNG.decode(PNG.encode(img));
  assert.equal(back.ok, true);
  assert.equal(back.width, 2);
  assert.equal(back.height, 2);
  assert.equal(back.channels, 3);
  assert.deepEqual([...back.data.subarray(0, 3)], [...img.data.subarray(0, 3)]);
});

t('缩放后尺寸正确（0.5×）', () => {
  const img = PNG.scale(PNG.rgbaToRgb(src), 0.5);
  assert.equal(img.width, 2);
  assert.equal(img.height, 2); // 3*0.5 = 1.5 → round 2
});

console.log('\n【2】真机：capturePng 两条路径');
if (process.argv.includes('--skip-device')) {
  console.log('  （--skip-device）');
} else {
  const adb = findAdb();
  const { serial } = await resolveSerial(adb, undefined, {});
  const st = await D.deviceState(adb, serial);
  const crop = { x: 60, y: 260, w: 960, h: 1120 };
  console.log(`  设备 ${serial} ${st.size}`);

  const fastTimes = [];
  const pngTimes = [];
  let fastShot = null;
  let pngShot = null;
  for (let i = 0; i < 3; i += 1) {
    await ta(`capturePng(raw) #${i + 1}`, async () => {
      const t0 = Date.now();
      const s = await D.capturePng(adb, serial, { crop });
      fastTimes.push(Date.now() - t0);
      assert.equal(s.ok, true, s.err);
      assert.equal(s.via, 'raw', `via=${s.via}`);
      assert.equal(s.width, crop.w, `宽 ${s.width}`);
      assert.equal(s.height, crop.h, `高 ${s.height}`);
      assert.equal(s.buf[0], 0x89); // PNG 头
      fastShot = s;
    });
    await ta(`capturePng(fast:false) #${i + 1}`, async () => {
      const t0 = Date.now();
      const s = await D.capturePng(adb, serial, { fast: false });
      pngTimes.push(Date.now() - t0);
      assert.equal(s.ok, true, s.err);
      pngShot = s;
    });
  }
  // 尺度一致性：快路径自己裁，所以尺寸必须等于请求；旧路径是整屏
  t('两条路径的画面尺寸自洽', () => {
    assert.equal(fastShot.width, crop.w);
    assert.equal(pngShot.width, Number(String(st.size).split('x')[0]));
  });
  const p50 = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
  console.log(`  快路径 p50 ${p50(fastTimes)}ms（${fastTimes.join('/')}） 旧路径 p50 ${p50(pngTimes)}ms（${pngTimes.join('/')}）`);
  t('快路径确实更快（省 > 400ms）', () => {
    assert.ok(p50(pngTimes) - p50(fastTimes) > 400, `只快了 ${p50(pngTimes) - p50(fastTimes)}ms`);
  });

  await ta('裁剪块的 OCR 能读出字（快路径的 buf 直接可 OCR）', async () => {
    const ocr = await D.ocrPng(fastShot.buf, { crop, lang: 'zh-Hans' });
    assert.equal(ocr.ok, true, ocr.err);
    assert.ok(ocr.lineCount > 0, '这块区域 0 行，可能根本没内容');
    assert.ok(ocr.lines.every((l) => l.x >= crop.x - 2 && l.y >= crop.y - 2), '坐标没还原到帧空间');
  });
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);