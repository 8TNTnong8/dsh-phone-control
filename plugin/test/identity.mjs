/**
 * identity.mjs — 纯单元测试（不需要手机）：页面指纹只认文字、不认方位。
 * 重点钉死三件事：
 *   1. 噪声/纯数字/过短过长的行不会被当锚点（否则每页都会互相"像"）；
 *   2. 同一页换布局/换顺序/少几个元素仍然认得出（这正是动态入口要的）；
 *   3. 不同的页不会互认，且"哪里都不像"时要明确说不像（不能猜）。
 */
import {
  anchorTokens, makePage, identifyAgainst, identifyPage, mostCommonPage, IDENTITY_LIMITS,
} from '../lib/identity.js';

const L = (text, extra = {}) => ({ text, x: 0, y: 0, w: 10, h: 10, ...extra });
const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── 1. anchorTokens ────────────────────────────────────────────────────
{
  const lines = [
    L('返回'), L('確認'), L('體力 111/240'), L('0'), L('...'),
    L('格黑娜學生廣場'), L('掃蕩'), L('大廳'), L('活動關卡'), L('這是一行很長很長很長的說明文字超過十四個字'),
    L('格黑娜學生廣場'), // 重复
  ];
  const a = anchorTokens(lines);
  record(1, '去掉通用按钮/纯数字/标签+数值', !a.some((t) => ['返回', '確認', '0', '...', '體力111/240'].includes(t.replace(/\s/g, ''))),
    a.join(' / '));
  record(2, '保留有辨识度的文字', a.includes('格黑娜學生廣場') && a.includes('活動關卡'), a.slice(0, 3).join(' / '));
  record(3, '去重 + 长度上限', a.filter((t) => t === '格黑娜學生廣場').length === 1 && a.every((t) => t.length <= 14), `${a.length} 个`);
  record(4, '上限 cap 生效', anchorTokens(Array.from({ length: 30 }, (_, i) => L(`錨點文字第${i}號`)), { cap: 5 }).length === 5, 'cap=5');
}

// ── 2. 同页不同布局 → 认得出 ──────────────────────────────────────────
{
  const page = makePage('大廳', [
    L('大廳'), L('格黑娜學生廣場'), L('活動關卡'), L('任務'), L('招募'), L('咖啡廳'), L('課程表'),
  ]);
  const shuffled = [
    L('招募'), L('活動關卡'), L('課程表'), L('格黑娜學生廣場'), L('大廳'), L('任務'),
  ];
  const r = identifyAgainst(page, shuffled);
  record(5, '顺序变了仍命中', r.hit === true && r.score >= 0.8, `score=${r.score} matched=${r.matchedCount}`);
  record(6, '少两个元素仍命中', identifyAgainst(page, shuffled.slice(0, 5)).hit === true, `score=${identifyAgainst(page, shuffled.slice(0, 5)).score}`);
  record(7, '锚点里没有坐标字段', page.anchors.every((t) => typeof t === 'string'), JSON.stringify(page).slice(0, 60) + '…');
}

// ── 3. 不同页不互认 + 长锚点容 1 字错 ────────────────────────────────────
{
  const lobby = makePage('大廳', [L('大廳'), L('活動關卡'), L('咖啡廳'), L('課程表'), L('任務')]);
  const shop = makePage('商店', [L('商店'), L('購買'), L('庫存'), L('每日更新'), L('青輝石')]);
  record(8, '不同页不互认', identifyAgainst(shop, lobby.anchors.map((t) => L(t))).hit === false, '商店锚点 vs 大厅屏');
  const near = ['格黑娜學生廣场', '活動關卡', '課程表', '任務', '大廳'];
  const longPage = makePage('活動', [L('格黑娜學生廣場'), L('活動關卡'), L('課程表'), L('任務'), L('大廳')]);
  const r = identifyAgainst(longPage, near.map((t) => L(t)));
  record(9, '长锚点容 1 字 OCR 错', r.hit === true && r.matched.includes('格黑娜學生廣場'), `score=${r.score}`);
  const shortPage = makePage('短词', [L('大廳'), L('任務'), L('活動'), L('咖啡廳'), L('課程表')]);
  record(10, '短锚点不放宽容错', identifyAgainst(shortPage, ['大聽'].map((t) => L(t))).hit === false, '短词错 1 字不该认');
}

// ── 4. identifyPage 的取舍与"哪里都不像" ────────────────────────────────
{
  const pages = [
    makePage('大廳', [L('大廳'), L('活動關卡'), L('咖啡廳'), L('課程表'), L('任務')]),
    makePage('商店', [L('商店'), L('購買'), L('庫存'), L('青輝石'), L('每日更新')]),
  ];
  const hit = identifyPage(pages, [L('購買'), L('商店'), L('庫存'), L('每日更新'), L('青輝石')]);
  record(11, '多页里挑对', hit.ok === true && hit.best.name === '商店', `${hit.best.name} ${hit.best.score}`);
  const none = identifyPage(pages, ['設定', '關於手機', '系統更新', '語言與輸入設定'].map((t) => L(t)));
  record(12, '哪里都不像 → ok=false 且 anywhere=false', none.ok === false && none.best.score === 0, `best=${none.best?.name} ${none.best?.score}`);
  record(13, '阈值常量符合文档', IDENTITY_LIMITS.MIN_SCORE === 0.6 && IDENTITY_LIMITS.MIN_MATCHED === 3, JSON.stringify({ s: IDENTITY_LIMITS.MIN_SCORE, m: IDENTITY_LIMITS.MIN_MATCHED }));
}

// ── 5. mostCommonPage（"复位用哪一页"的默认值） ─────────────────────────
{
  const pages = [makePage('A', [L('甲組'), L('乙組'), L('丙組'), L('丁組')]), makePage('B', [L('戊組'), L('己組'), L('庚組'), L('辛組')]), makePage('C', [L('子組'), L('丑組'), L('寅組'), L('卯組')])];
  record(14, '默认取入口最多的页', mostCommonPage(pages)?.name === 'A', mostCommonPage(pages)?.name ?? 'null');
  record(15, '有使用记录时按记录', mostCommonPage(pages, { B: 3, A: 1 })?.name === 'B', 'B:3 / A:1');
}

const fails = results.filter((r) => !r.ok);
console.log(`\n== 结果：${results.length - fails.length} PASS / ${fails.length} FAIL ==`);
process.exitCode = fails.length === 0 ? 0 : 1;