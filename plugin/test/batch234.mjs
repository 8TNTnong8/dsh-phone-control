// 第 2-4 批自测（离线）：轮播指纹 / 空白判据 / 键盘遮挡 / 结构化读屏。
import * as D from '../lib/device.js';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ok ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name} ${extra}`);
  }
};

console.log('1) rectOf');
{
  const r = D.rectOf('dialog', 1080, 2400);
  ok('dialog 竖屏', r.ok && r.x === 65 && r.y === 528 && r.w === 950 && r.h === 1344, JSON.stringify(r));
  const b = D.rectOf('bottom', 2400, 1080);
  ok('bottom 横屏', b.ok && b.x === 0 && b.y === 778 && b.w === 2400 && b.h === 302, JSON.stringify(b));
  ok('没有尺寸就报错', D.rectOf('dialog', 0, 0).ok === false);
  ok('不认识的名字报错', D.rectOf('nope', 1080, 2400).ok === false);
  const full = D.rectOf(null, 1080, 2400);
  ok('null = 整屏', full.ok && full.full === true && full.w === 1080);
  const ex = D.rectOf({ x: -50, y: 10, w: 99999, h: 30 }, 200, 100);
  ok('显式矩形夹紧', ex.ok && ex.x === 0 && ex.w === 200 && ex.y === 10);
}

console.log('2) sigOfRaw / lumaOfRaw');
{
  const W = 64;
  const H = 64;
  const data = Buffer.alloc(W * H * 4, 0);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const left = x < 32;
      data[i] = left ? 255 : 0;
      data[i + 1] = left ? 0 : 255;
      data[i + 2] = 0;
      data[i + 3] = 255;
    }
  }
  const raw = { ok: true, width: W, height: H, data };
  const s = D.sigOfRaw(raw, null, 8);
  ok('整帧指纹非空', s.ok && s.sig.length > 0 && s.sig.length % 3 === 0, `len=${s.sig?.length}`);
  const leftSig = D.sigOfRaw(raw, { x: 0, y: 0, w: 32, h: 64 }, 8);
  const rightSig = D.sigOfRaw(raw, { x: 32, y: 0, w: 32, h: 64 }, 8);
  ok('区域指纹尺寸不同', leftSig.ok && leftSig.width === 32 && rightSig.ok);
  const dist = D.sigDistance(leftSig, rightSig);
  ok('左红/右绿差距很大', dist !== null && dist > 50, `d=${dist}`);
  ok('空区域报错', D.sigOfRaw(raw, { x: 0, y: 0, w: 0, h: 0 }, 8).ok === false);
  const black = { ok: true, width: W, height: H, data: Buffer.alloc(W * H * 4, 0) };
  const lb = D.lumaOfRaw(black);
  ok('全黑亮度 0', lb.mean === 0 && lb.std === 0, JSON.stringify(lb));
}

console.log('3) isBlankLuma（D5）');
{
  ok('黑屏算空白', D.isBlankLuma({ mean: 2, std: 1 }) === true);
  ok('正常页不算空白', D.isBlankLuma({ mean: 60, std: 40 }) === false);
  ok('纯色但很暗也算空白', D.isBlankLuma({ mean: 7, std: 5 }) === true);
  ok('没有 luma 不算空白', D.isBlankLuma(null) === false);
}

console.log('4) 轮播卡片聚类（D1）');
{
  const mk = (r) => ({ ok: true, sig: Array.from({ length: 4 * 3 }, () => r) });
  const a = mk(10);
  const b = mk(200);
  const tol = 8;
  ok('同一张卡差距 < 阈值', D.sigDistance(a, mk(12)) <= tol);
  ok('不同卡差距 > 阈值', D.sigDistance(a, b) > tol);
}

console.log('5) groupRows / parseChoiceBlock（D3）');
{
  const L = (text, x, y, w = 120, h = 30) => ({ text, x, y, w, h, cx: x + Math.round(w / 2), cy: y + Math.round(h / 2) });
  const lines = [
    L('下列哪一個是', 100, 300, 300),
    L('正確答案？', 420, 300, 200),
    L('A.', 100, 400, 40),
    L('紅色', 160, 400, 80),
    L('B.', 100, 460, 40),
    L('綠色', 160, 460, 80),
    L('C.', 100, 520, 40),
    L('藍色', 160, 520, 80),
    L('D.', 100, 580, 40),
    L('黃色', 160, 580, 80),
    L('12 / 100', 900, 2200, 120),
  ];
  const rows = D.groupRows(lines);
  ok('行带数 = 6', rows.length === 6, `rows=${rows.length}`);
  ok('同一行碎片合并', rows[0].text.includes('下列哪一個是') && rows[0].text.includes('正確答案？'));
  const p = D.parseChoiceBlock(lines, { frameH: 2400 });
  ok('题面读出来了', p.question.includes('下列哪一個是'), p.question);
  ok('四个选项', p.options.length === 4, `n=${p.options.length}`);
  ok('选项键 A-D', p.options.map((o) => o.key).join('') === 'ABCD', p.options.map((o) => o.key).join(''));
  ok('选项带正文', p.options[0].text === '紅色', p.options[0].text);
  ok('选项带坐标', Number.isFinite(p.options[0].cx) && Number.isFinite(p.options[0].cy));
  ok('进度解析', p.progress && p.progress.num === 12 && p.progress.den === 100, JSON.stringify(p.progress));
  ok('没被裁', p.truncated === false);
  const p2 = D.parseChoiceBlock([...lines, L('D. 黃色', 100, 2390, 200)], { frameH: 2400 });
  ok('贴底判为被裁', p2.truncated === true);
  const p3 = D.parseChoiceBlock([L('這一頁沒有選項', 100, 400, 300)], { frameH: 2400 });
  ok('没有选项时给提示', p3.options.length === 0 && Boolean(p3.hint));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);