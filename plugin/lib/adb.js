/**
 * adb.js — adb 发现与调用封装。
 *
 * 设计要点（都是这台机器上踩出来的）：
 *   - 本机 PATH 里**没有** adb，唯一可用的副本藏在 QtScrcpy 目录里（路径含中文）。
 *     所以按「配置 → 常用候选 → where adb → 有限深度扫描 D:\ C:\」的顺序找，结果缓存。
 *   - 一律用 spawn 传数组参数，**不经过 shell**：Windows → cmd → adb → sh 的引号地狱
 *     在 PS 里表现为 `/system/bin/sh: RSSI: inaccessible or not found`，用 spawn 后消失。
 *   - 设备选择永不靠猜：显式 serial > 唯一在线设备 > 配置的 primarySerial；多台且未指定
 *     就报错并列出全部。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CACHE_FILE = path.join(process.env.TEMP || process.env.TMP || '.', 'dsh-phone-adb.json');

/** 候选路径：优先级从高到低。 */
function candidateAdbPaths(configPath) {
  const list = [];
  if (configPath) list.push(configPath);
  if (process.env.DSH_PHONE_ADB) list.push(process.env.DSH_PHONE_ADB);
  list.push('D:\\工具\\QtScrcpy-win-x64-v2.2.1\\QtScrcpy-win-x64-v2.2.1\\adb.exe');
  list.push('D:\\工具\\WsaToolbox_v1.3.0\\WsaToolbox_v1.3.0\\adb\\adb.exe');
  const local = process.env.LOCALAPPDATA;
  if (local) list.push(path.join(local, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
  const profile = process.env.DSH_PROFILE_DIR;
  if (profile) list.push(path.join(profile, 'node_modules', '.bin', 'adb.exe'));
  return [...new Set(list)];
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** `where adb`：PATH 里若真有 adb，优先用它。 */
function whereAdb() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    try {
      const p = spawn('where', ['adb.exe'], { windowsHide: true });
      let out = '';
      p.stdout.on('data', (b) => {
        out += b.toString('utf8');
      });
      p.on('error', () => finish(null));
      p.on('close', () => {
        const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
        finish(first && isFile(first) ? first : null);
      });
    } catch {
      finish(null);
    }
  });
}

/** 有限深度扫描：只在 D:\ 与 C:\ 的 3 层以内找 adb.exe，且只认 QtScrcpy / platform-tools。 */
function scanForAdb() {
  const roots = ['D:\\', 'C:\\'];
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 3 || hits.length > 0) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (hits.length > 0) return;
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase() === 'adb.exe') {
        const low = full.toLowerCase();
        if (low.includes('qtscrcpy') || low.includes('platform-tools')) hits.push(full);
        continue;
      }
      if (e.isDirectory() && depth < 3) walk(full, depth + 1);
    }
  };
  for (const r of roots) walk(r, 0);
  return hits[0] ?? null;
}

let cachedAdb = null;

/**
 * 找到 adb 可执行文件（带缓存：内存 → 临时文件 → 现场发现）。
 * @param {string} [configPath]
 * @returns {string}
 */
export function findAdb(configPath) {
  if (configPath && isFile(configPath)) return configPath;
  if (cachedAdb && isFile(cachedAdb)) return cachedAdb;
  for (const p of candidateAdbPaths(configPath)) {
    if (isFile(p)) {
      cachedAdb = p;
      return p;
    }
  }
  try {
    const saved = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (typeof saved?.adb === 'string' && isFile(saved.adb)) {
      cachedAdb = saved.adb;
      return saved.adb;
    }
  } catch {
    /* 没有缓存文件很正常 */
  }
  const scanned = scanForAdb();
  if (scanned) {
    cachedAdb = scanned;
    try {
      fs.writeFileSync(CACHE_FILE, JSON.stringify({ adb: scanned, at: Date.now() }));
    } catch {
      /* 写不进临时文件不影响使用 */
    }
    return scanned;
  }
  throw new Error('找不到 adb.exe：请在插件配置 adbPath 里指定，或设 DSH_PHONE_ADB 环境变量');
}

/**
 * 异步找 adb（会走 `where`）。
 * @param {string} [configPath]
 * @returns {Promise<string>}
 */
export async function findAdbAsync(configPath) {
  if (configPath && isFile(configPath)) return configPath;
  if (cachedAdb && isFile(cachedAdb)) return cachedAdb;
  const viaWhere = await whereAdb();
  if (viaWhere) {
    cachedAdb = viaWhere;
    return viaWhere;
  }
  return findAdb(configPath);
}

/**
 * 跑一次 adb。
 * @param {string} adb
 * @param {string[]} args
 * @param {{timeoutMs?: number, encoding?: 'utf8'|null}} [opts] encoding=null 时返回 Buffer
 * @returns {Promise<{code: number|null, stdout: any, stderr: string, ms: number}>}
 */
export function run(adb, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const binary = opts.encoding === null;
  return new Promise((resolve) => {
    const started = Date.now();
    const out = [];
    let err = '';
    let timer = null;
    let timedOut = false;
    let child;
    try {
      child = spawn(adb, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout: binary ? Buffer.alloc(0) : '', stderr: String(e?.message ?? e), ms: 0 });
      return;
    }
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => {
      err += b.toString('utf8');
    });
    child.on('error', (e) => {
      err += String(e?.message ?? e);
    });
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      const buf = Buffer.concat(out);
      resolve({
        code,
        stdout: binary ? buf : buf.toString('utf8'),
        stderr: err,
        timedOut,
        ms: Date.now() - started,
      });
    });
  });
}

/**
 * 在设备上执行一条 shell 命令（整条作为单个参数交给设备 sh，管道/重定向都可用）。
 * @param {string} adb
 * @param {string} serial
 * @param {string} cmd
 * @param {{timeoutMs?: number, binary?: boolean}} [opts]
 */
export async function shell(adb, serial, cmd, opts = {}) {
  const args = serial ? ['-s', serial, 'shell', cmd] : ['shell', cmd];
  const r = await run(adb, args, { timeoutMs: opts.timeoutMs ?? 30000, encoding: opts.binary ? null : 'utf8' });
  const out = opts.binary ? r.stdout : String(r.stdout ?? '').trim();
  return {
    ok: r.code === 0,
    code: r.code,
    out,
    // 别名：工具层统一按 stdout/stderr 取，省得记两套命名
    stdout: out,
    stderr: r.stderr,
    err: r.stderr.trim(),
    // ⚠️ 被超时 kill 时 code=null、标准输出可能只收到一半。
    //    不把这件事标出来，调用方会以为"命令没输出 / 手机死了"（实测被吐槽过）。
    timedOut: r.timedOut === true,
    timeoutMs: opts.timeoutMs ?? 30000,
    ms: r.ms,
  };
}

/**
 * `adb exec-out`：二进制安全，不经设备侧换行转换。
 * @param {string} adb
 * @param {string} serial
 * @param {string[]} args
 * @param {{timeoutMs?: number}} [opts]
 */
export async function execOut(adb, serial, args, opts = {}) {
  const full = serial ? ['-s', serial, 'exec-out', ...args] : ['exec-out', ...args];
  const r = await run(adb, full, { timeoutMs: opts.timeoutMs ?? 30000, encoding: null });
  return { ok: r.code === 0, code: r.code, buf: r.stdout, stdout: r.stdout, stderr: r.stderr, err: r.stderr.trim(), ms: r.ms };
}

/** 解析 `adb devices -l` 的输出。 */
function parseDevices(text) {
  const devices = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('List of devices') || s.startsWith('*')) continue;
    const parts = s.split(/\s+/);
    const serial = parts[0];
    if (!serial || !parts[1]) continue;
    const state = parts[1];
    const extra = {};
    for (const token of parts.slice(2)) {
      const i = token.indexOf(':');
      if (i > 0) extra[token.slice(0, i)] = token.slice(i + 1);
    }
    devices.push({
      serial,
      state,
      model: extra.model ?? '',
      product: extra.product ?? '',
      device: extra.device ?? '',
      transportId: extra.transport_id ? Number(extra.transport_id) : null,
      transport: serial.includes(':') ? 'tcp' : 'usb',
    });
  }
  return devices;
}

/**
 * 列设备（含 `adb start-server` 的容错）。
 * @param {string} adb
 */
export async function listDevices(adb) {
  let r = await run(adb, ['devices', '-l'], { timeoutMs: 15000 });
  if (r.code !== 0 && /daemon not running|starting now/i.test(r.stderr)) {
    r = await run(adb, ['devices', '-l'], { timeoutMs: 20000 });
  }
  return parseDevices(r.stdout);
}

/**
 * 选出要操作的那台设备。**永不猜**：多台且未指定就报错。
 * @param {string} adb
 * @param {string|undefined} want
 * @param {{primarySerial?: string}} [opts]
 * @returns {Promise<{serial: string, device: object, devices: object[]}>}
 */
export async function resolveSerial(adb, want, opts = {}) {
  const devices = await listDevices(adb);
  const ready = devices.filter((d) => d.state === 'device');
  const label = (d) => `${d.serial}${d.model ? ` (${d.model})` : ''}`;
  if (want) {
    const hit = devices.find((d) => d.serial === want || d.serial.startsWith(want));
    if (!hit) {
      throw new Error(`找不到设备 ${want}。当前：${devices.map(label).join(', ') || '（无）'}`);
    }
    if (hit.state !== 'device') throw new Error(`设备 ${label(hit)} 状态是 ${hit.state}（未授权/离线），先处理连接`);
    return { serial: hit.serial, device: hit, devices };
  }
  const primary = opts.primarySerial;
  if (primary) {
    const hit = ready.find((d) => d.serial === primary || d.serial.startsWith(primary));
    if (hit) return { serial: hit.serial, device: hit, devices };
  }
  if (ready.length === 1) return { serial: ready[0].serial, device: ready[0], devices };
  if (ready.length === 0) {
    const shown = devices.map(label).join(', ');
    throw new Error(`没有可用设备（全部状态：${shown || '无'}）。检查 USB 调试授权或 adb connect。`);
  }
  throw new Error(`接了 ${ready.length} 台设备，必须用 serial 指定：${ready.map(label).join(', ')}`);
}