/**
 * consent.js — 敏感页（FLAG_SECURE）的"问用户"闸门。
 *
 * 用户定的规则（2026-12-01，m11271）：
 *   - 敏感页**要先问用户**是否允许读取；
 *   - 与对话权限挂钩：**完全权限的对话只在第一次问**，允许后本对话一直有效；
 *     其它权限**每次敏感页都要问**；
 *   - 换一个对话重新计。
 *
 * 为什么必须问：FLAG_SECURE 页面 `screencap` 返回 0 字节，adb 侧**没有任何旁路**
 * （这是系统设计）。能做的只有"用无障碍树读"，而那等于读用户的密码框/二维码/银行页。
 * 所以闸门不是技术限制，是**同意**。
 *
 * 存储：`%TEMP%\dsh-phone\consent-<serial>.json`，键是对话 scope（session id）。
 * 用临时目录是刻意的——scope 是"这次对话"，跨重启的持久授权本来就不该有。
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const LEVELS = { FULL: 'full', OTHER: 'other' };

function dir() {
  const d = path.join(os.tmpdir(), 'dsh-phone');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 该设备的同意文件路径。 */
export function consentFile(serial) {
  return path.join(dir(), `consent-${String(serial || 'unknown')}.json`);
}

/** 读（不存在就返回空结构）。 */
export function loadConsent(serial) {
  const f = consentFile(serial);
  try {
    const raw = fs.readFileSync(f, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && obj.scopes && typeof obj.scopes === 'object') {
      return { serial: String(serial || ''), file: f, exists: true, scopes: obj.scopes };
    }
  } catch {
    /* 没有文件 / 坏了都当空 */
  }
  return { serial: String(serial || ''), file: f, exists: false, scopes: {} };
}

export function saveConsent(serial, state) {
  const f = consentFile(serial);
  const body = { serial: String(serial || ''), updatedAt: new Date().toISOString(), scopes: state?.scopes ?? {} };
  fs.writeFileSync(f, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  return f;
}

/** 权限串 → 询问等级。判不出来一律按 other（每次都问）。 */
export function levelOf(perm) {
  const s = String(perm ?? '').toLowerCase();
  if (s.includes('danger') || s.includes('full')) return LEVELS.FULL;
  return LEVELS.OTHER;
}

function scopeOf(scope) {
  return String(scope ?? 'unknown-session');
}

/** 这一页敏感内容，现在要不要问。 */
export function consentNeeded(serial, { perm, scope } = {}) {
  const level = levelOf(perm);
  const st = loadConsent(serial);
  const rec = st.scopes[scopeOf(scope)]?.[level] ?? null;
  const grantedAt = rec?.grantedAt ?? null;
  // 完全权限：同一对话里授权过就一直算有；其它权限：永远要问
  const needed = level === LEVELS.FULL ? !grantedAt : true;
  return { level, needed, grantedAt, scope: scopeOf(scope), ask: needed ? askText(level) : null };
}

/** 记下"用户这次同意了"。 */
export function noteGranted(serial, { perm, scope } = {}) {
  const level = levelOf(perm);
  const st = loadConsent(serial);
  const key = scopeOf(scope);
  st.scopes[key] = st.scopes[key] ?? {};
  const prev = st.scopes[key][level] ?? {};
  st.scopes[key][level] = {
    grantedAt: new Date().toISOString(),
    count: Number(prev.count ?? 0) + 1,
  };
  saveConsent(serial, st);
  return st.scopes[key][level];
}

/** 记下"这次问过但没被同意"（只用于诊断展示，不会解锁）。 */
export function noteAsked(serial, { perm, scope } = {}) {
  const level = levelOf(perm);
  const st = loadConsent(serial);
  const key = scopeOf(scope);
  st.scopes[key] = st.scopes[key] ?? {};
  const prev = st.scopes[key][`${level}:asked`] ?? { count: 0 };
  st.scopes[key][`${level}:asked`] = { lastAt: new Date().toISOString(), count: Number(prev.count ?? 0) + 1 };
  saveConsent(serial, st);
  return st.scopes[key][`${level}:asked`];
}

/** 清掉某台设备的所有同意（换人用/用户要求撤回时）。 */
export function clearConsent(serial) {
  const f = consentFile(serial);
  try { fs.unlinkSync(f); return { ok: true, file: f }; } catch (e) { return { ok: false, file: f, err: String(e?.message ?? e) }; }
}

/** 问用户的那句话（模型拿到后转述，不要自己替用户答）。 */
export function askText(level) {
  const head = '这页被系统标记为敏感（FLAG_SECURE）：截图会返回 0 字节，adb 没有旁路。';
  const tail = '我可以用**无障碍树**读它（等于读这页的文字内容），但需要你同意。';
  if (level === LEVELS.FULL) {
    return `${head}\n${tail}\n你现在是完全权限，所以我只问这一次——同意后本对话内不再问（换个对话会重新问）。\n同意就回"允许"，并让我带上 allowSecure:true 重试；不同意我就停在这里。`;
  }
  return `${head}\n${tail}\n你当前的权限不是完全权限，所以每次遇到敏感页我都会再问一次。\n同意就回"允许"，并让我带上 allowSecure:true 重试。`;
}