// 页面身份：只用"屏上有哪些字"来认页，不用任何坐标/方位。
// 这样换游戏主题、换分辨率、换语言包都不至于整个失效——最差也就是要重新 learn 一次。
//
// 为什么不用坐标：游戏的活动入口是轮播的，卡片位置每次都在变；一旦签名里带位置，
// 同一页在不同帧上就会被判成"不认识"。（2026-12-01 的教训）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { canon, levenshtein, normalizeOcrText, squash } from './ocr.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(HERE, '..', 'state');

// 这些是"到处都有"的字，不能当锚点（状态栏、通用按钮、货币单位…）
const NOISE = new Set([
  'ok', 'cancel', 'back', 'close', 'yes', 'no',
  '確定', '确定', '取消', '返回', '關閉', '关闭', '開始', '开始', '完成', '繼續', '继续',
  '是', '否', '好', '上一頁', '下一頁', '上一页', '下一页', '確定嗎', '確認', '确认',
  '體力', '体力', '金幣', '金币', '鑽石', '钻石', '設定', '设置', '選單', '菜单',
]);

const MIN_LEN = 2;
const MAX_LEN = 14;
const MAX_ANCHORS = 14;
const MIN_SCORE = 0.6;
const MIN_MATCHED = 3;

/** 从 OCR 行里抽出"可当锚点"的文字 token（归一化、去噪、去重）。纯文本，不含任何位置信息。 */
export function anchorTokens(lines, opts = {}) {
  const minLen = opts.minLen ?? MIN_LEN;
  const maxLen = opts.maxLen ?? MAX_LEN;
  const out = [];
  const seen = new Set();
  for (const l of lines ?? []) {
    let t = squash(normalizeOcrText(l.text ?? ''));
    if (!t) continue;
    t = t.replace(/^[·`'"\-,.。、:：!?！？()（）\[\]【】<>《》|/\\]+|[·`'"\-,.。、:：!?！？()（）\[\]【】<>《》|/\\]+$/g, '');
    if (!t) continue;
    const c = canon(t);
    if (c.length < minLen || c.length > maxLen) continue;
    if (NOISE.has(c)) continue;
    // 纯数字/纯符号/纯货币数字（如 111/240、63,716）不稳定，不当锚点
    if (!/[a-z\u4e00-\u9fff]/i.test(c)) continue;
    if (/^\d+([/\-.,]\d+)*$/.test(c)) continue;
    // 「體力111/240」这种标签+数值：数值会变，整行当锚点会让同页不同帧认不出来
    const digits = (c.match(/\d/g) ?? []).length;
    if (digits / c.length > 0.4) continue;
    if (seen.has(c)) continue;
    seen.add(c);
    out.push(t);
    if (out.length >= (opts.cap ?? MAX_ANCHORS)) break;
  }
  return out;
}

/** 库里的一条页面：名字 + 锚点文字 + 学习时间。 */
export function makePage(name, lines, opts = {}) {
  const anchors = anchorTokens(lines, opts);
  if (anchors.length === 0) throw new Error('这一屏几乎没有可当锚点的文字（OCR 读到 0 行？），学不了');
  return { name: String(name), anchors, learnedAt: new Date().toISOString(), ocrLines: (lines ?? []).length };
}

/**
 * 比对：这一屏像不像某页。返回命中的锚点、比例与判定。
 * 容错只对长度 >=5 的锚点放 1 个字的错（短词放宽容错会误认）。
 */
export function identifyAgainst(page, lines) {
  const have = new Set((lines ?? []).map((l) => canon(l.text ?? '')));
  const haveList = [...have];
  const matched = [];
  const missed = [];
  for (const a of page.anchors ?? []) {
    const c = canon(a);
    if (have.has(c)) { matched.push(a); continue; }
    if (c.length >= 5 && haveList.some((h) => Math.abs(h.length - c.length) <= 2 && levenshtein(h, c) <= 1)) {
      matched.push(a);
      continue;
    }
    missed.push(a);
  }
  const score = page.anchors?.length ? matched.length / page.anchors.length : 0;
  const hit = matched.length >= MIN_MATCHED && score >= MIN_SCORE;
  return { name: page.name, hit, score: Math.round(score * 1000) / 1000, matched, missed, matchedCount: matched.length };
}

/** 对库里所有页面打分，取最高分（best 可能是"哪里都不像"）。 */
export function identifyPage(pages, lines) {
  const all = (pages ?? []).map((p) => identifyAgainst(p, lines)).sort((a, b) => b.score - a.score || b.matchedCount - a.matchedCount);
  const best = all[0] ?? null;
  return { best, all, ok: Boolean(best?.hit), anywhere: Boolean(best && best.score > 0) };
}

export function pagesFile(serial) {
  return path.join(STATE_DIR, `pages-${String(serial).replace(/[^\w.-]/g, '_')}.json`);
}

export function loadPages(serial) {
  try {
    const j = JSON.parse(fs.readFileSync(pagesFile(serial), 'utf8'));
    return Array.isArray(j.pages) ? j.pages : [];
  } catch {
    return [];
  }
}

export function savePages(serial, pages) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(pagesFile(serial), JSON.stringify({ serial, updatedAt: new Date().toISOString(), pages }, null, 2), 'utf8');
  return pagesFile(serial);
}

export function upsertPage(serial, page) {
  const pages = loadPages(serial).filter((p) => p.name !== page.name);
  pages.push(page);
  savePages(serial, pages);
  return pages;
}

export function forgetPage(serial, name) {
  const before = loadPages(serial);
  const after = before.filter((p) => p.name !== name);
  savePages(serial, after);
  return { removed: before.length - after.length, left: after.length };
}

/** 入口最多的那一页最稳（用户 2026-12-01 的判断）：用它当"锚点页/首页"。 */
export function mostCommonPage(pages, usage = {}) {
  if (!pages?.length) return null;
  return [...pages].sort((a, b) => (usage[b.name] ?? 0) - (usage[a.name] ?? 0) || (b.anchors?.length ?? 0) - (a.anchors?.length ?? 0))[0];
}

export const IDENTITY_LIMITS = { MIN_SCORE, MIN_MATCHED, MAX_ANCHORS, STATE_DIR };
export { STATE_DIR, NOISE };