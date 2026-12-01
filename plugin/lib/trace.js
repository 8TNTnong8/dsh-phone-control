// 只追加的操作日志。目标（用户 2026-12-01 要求）：可读、可写入，但**不可编辑、不可删除**。
//
// 实测出来的工程事实（写在最前面，避免后人重踩）：
//   1) "只能追加不能覆盖"用纯 ACL 在 Windows 上做不到干净：只给 (Read,AppendData) 时
//      Node 的 fs.appendFileSync / PowerShell 的 Add-Content / [IO.File]::Open(Append) /
//      cmd 的 >> 全部被拒（libuv 要的是完整写句柄）；最后发现"保留原权限 + 只 DENY DE"可行：
//      追加照常、删除被拒。
//   2) 删除：文件上 DENY(DE) + 目录上 DENY(DC) 两条一起才稳（只 DENY(DC) 时，文件自身 ACE
//      里的 DELETE 仍然让删除成功——实测踩过）。
//   3) "不可编辑"没法既拦改写又留追加，所以改用**哈希链**：每条记录带前一条的 sha256，
//      读取时校验整条链，被改一行就断在第几行（phone_trace action=check 会报）。
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';

function traceDir() {
  const base = process.env.TEMP || os.tmpdir();
  return path.join(base, 'dsh-phone');
}

export function traceFile(serial) {
  return path.join(traceDir(), `trace-${serial}.jsonl`);
}

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
const me = () => `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;

function icacls(args) {
  return new Promise((resolve) => {
    execFile('icacls', args, { timeout: 8000, windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? String(err.message) : null });
    });
  });
}

export function ensureTraceFile(serial) {
  const file = traceFile(serial);
  fs.mkdirSync(traceDir(), { recursive: true });
  if (!fs.existsSync(file)) {
    const head = { at: new Date().toISOString(), serial, tool: 'trace-begin', ok: true, brief: '日志开始', prev: 'genesis' };
    head.hash = sha(JSON.stringify({ ...head, hash: undefined }));
    fs.writeFileSync(file, JSON.stringify(head) + '\n', 'utf8');
  }
  lockDir();
  return file;
}

let dirLocked = false;
function lockDir() {
  if (dirLocked || process.platform !== 'win32') return;
  dirLocked = true;
  icacls([traceDir(), '/deny', `${me()}:(DC)`]).catch(() => {});
}

async function lockFileAcl(file) {
  if (process.platform !== 'win32') return { ok: false, err: '只实现了 Windows ACL' };
  return icacls([file, '/deny', `${me()}:(DE)`]);
}

function readLines(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return text.split('\n').filter(Boolean);
}

export async function appendTrace(serial, entry) {
  const file = ensureTraceFile(serial);
  const prevLine = readLines(file).pop() || '';
  let prevHash = 'genesis';
  try { prevHash = JSON.parse(prevLine).hash ?? 'genesis'; } catch { /* 头一行坏了就从头算 */ }
  const rec = { at: new Date().toISOString(), serial, ...entry, prev: prevHash };
  rec.hash = sha(JSON.stringify({ ...rec, hash: undefined }));
  try {
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    return { ok: false, file, err: `追加失败：${e.message}` };
  }
  const lock = await lockFileAcl(file);
  return { ok: true, file, size: fs.statSync(file).size, lock };
}

export function tailTrace(serial, n = 30) {
  const file = ensureTraceFile(serial);
  const lines = readLines(file);
  const tail = lines.slice(-Math.max(1, Math.min(200, n)));
  return {
    ok: true, file, lines: lines.length,
    entries: tail.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }),
  };
}

/** 校验哈希链：返回第一个断掉的行号（1 起）与原因；全对就 ok。 */
export function verifyTrace(serial) {
  const file = ensureTraceFile(serial);
  const lines = readLines(file);
  let prev = 'genesis';
  for (let i = 0; i < lines.length; i += 1) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { return { ok: false, line: i + 1, err: '这一行不是合法 JSON（被改过）' }; }
    const expect = sha(JSON.stringify({ ...rec, hash: undefined }));
    if (rec.hash !== expect) return { ok: false, line: i + 1, err: `第 ${i + 1} 行的内容与它自己的哈希对不上（被改过）` };
    if (rec.prev !== prev) return { ok: false, line: i + 1, err: `第 ${i + 1} 行的 prev 对不上上一行（中间被插入或删除过）` };
    prev = rec.hash;
  }
  return { ok: true, line: lines.length, lines: lines.length };
}

export function traceStat(serial) {
  const file = ensureTraceFile(serial);
  const st = fs.statSync(file);
  return { ok: true, file, size: st.size, mtime: st.mtime.toISOString() };
}