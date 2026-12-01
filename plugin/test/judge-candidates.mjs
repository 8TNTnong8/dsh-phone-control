// 判定表（decideMode）+ 候选条（pickCandidate）的纯函数测试，不碰真机
// 跑：node test/judge-candidates.mjs
import { decideMode } from '../lib/device.js';
import { pickCandidate, stripSpace } from '../lib/device.js';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`✓ ${name}`); }
  else { fail += 1; console.log(`✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const node = (o) => ({ x1: 0, y1: 0, w: 100, h: 40, clickable: false, text: null, className: 'android.widget.TextView', ...o });

// —— decideMode ——
{
  const many = Array.from({ length: 60 }, (_, i) => node({ text: `設定 ${i}`, clickable: i < 10 }));
  const d = decideMode({ nodes: many, frameW: 1080, frameH: 2400 });
  check('60 个带文字节点 → structure', d.mode === 'structure', d.mode);
}
{
  const canvas = [node({ w: 1080, h: 2400, className: 'android.webkit.WebView' })];
  const d = decideMode({ nodes: canvas, frameW: 1080, frameH: 2400 });
  check('WebView 单节点 → ocr', d.mode === 'ocr', d.mode);
}
{
  const root = [node({ w: 1080, h: 2400, className: 'android.widget.FrameLayout' })];
  const d = decideMode({ nodes: root, frameW: 1080, frameH: 2400 });
  check('只有根节点（铺满全屏）→ ocr', d.mode === 'ocr', d.mode);
}
{
  const many = Array.from({ length: 40 }, () => node({ text: '藍牙', clickable: true }));
  many[0] = node({ w: 1080, h: 2400, className: 'android.widget.FrameLayout', text: null });
  const d = decideMode({ nodes: many, frameW: 1080, frameH: 2400 });
  check('根节点铺满但树很厚 → 仍是 structure', d.mode === 'structure', `${d.mode} / ${d.reason}`);
}
{
  const d = decideMode({ nodes: [], frameW: 1080, frameH: 2400, secure: true });
  check('FLAG_SECURE → structure-only', d.mode === 'structure-only', d.mode);
}
{
  const d = decideMode({ nodes: [], frameW: 1080, frameH: 2400 });
  check('空树 → ocr', d.mode === 'ocr', d.mode);
}

// —— pickCandidate ——
{
  // 日志里真实出现过的那一行：候选被 OCR 连着念成一行
  const line = { text: '凸 侧 视 测 试', x: 0, y: 1380, w: 400, h: 50 };
  const p = pickCandidate([line], '测试');
  check('连成一行时按空格切 token 命中', p.ok && p.candidate === '测试', JSON.stringify(p.candidates));
  check('token 子框落在这行的 y 上', p.ok && p.box.y === 1380);
  check('子框宽度只覆盖两个词', p.ok && p.box.w > 0 && p.box.w < 400, String(p.box?.w));
}
{
  const line = { text: '搜索', x: 100, y: 1500, w: 100, h: 50 };
  const p = pickCandidate([line], '搜索');
  check('整行恰好相等 → exact', p.ok && p.exact === true);
}
{
  const line = { text: '搜索', x: 100, y: 1500, w: 100, h: 50 };
  const p = pickCandidate([line], '搜');
  check('目标词在行首 → 前缀命中（整行即该候选）', p.ok && p.box.x === 100 && p.box.w === 100, JSON.stringify(p.box));
}
{
  const line = { text: '搜索', x: 100, y: 1500, w: 100, h: 50 };
  const p = pickCandidate([line], '搜', { minY: 2000 });
  check('minY 过滤掉 y+ h 不够的行', p.ok === false);
}
{
  check('stripSpace 去全角空格', stripSpace(' sōu\u3000搜') === 'sōu搜', stripSpace(' sōu\u3000搜'));
}

console.log(`\n${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);