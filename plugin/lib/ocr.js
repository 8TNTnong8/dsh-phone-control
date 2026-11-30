/**
 * Windows 自带 OCR（WinRT Windows.Media.Ocr）——不 root、不在手机上装任何东西。
 *
 * 为什么走 PowerShell：Node 侧没有 WinRT 绑定，装 npm 包要编译/联网；
 * 而 `powershell.exe -File script.ps1` 是这台机器上唯一零依赖的 WinRT 入口。
 *
 * 边界（文档里也写了）：只认**屏幕上渲染出来的文字**。游戏里的美术字、
 * 极小的反锯齿字、深色背景上的低对比字会漏；中文靠系统 OCR 语言包。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SCRIPT_BODY = String.raw`param(
  [Parameter(Mandatory = $true)][string]$Image,
  [string]$Lang = 'zh-Hans',
  [Parameter(Mandatory = $true)][string]$OutFile
)
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

function Await($op, $type) {
  $m = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
  } | Select-Object -First 1
  $task = $m.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  return $task.Result
}

[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null

$Image = ($Image -replace '/', '\')
if (-not (Test-Path -LiteralPath $Image)) { throw "image not found: $Image" }

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Image)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = $null
try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($Lang)) } catch { $engine = $null }
if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if ($null -eq $engine) { throw 'no OCR engine available' }

$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

$lines = @()
foreach ($line in $result.Lines) {
  $ws = @()
  $minX = [double]::MaxValue; $minY = [double]::MaxValue; $maxX = 0.0; $maxY = 0.0
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    $ws += [pscustomobject][ordered]@{
      t = $w.Text
      x = [int][math]::Round($r.X)
      y = [int][math]::Round($r.Y)
      w = [int][math]::Round($r.Width)
      h = [int][math]::Round($r.Height)
    }
    if ($r.X -lt $minX) { $minX = $r.X }
    if ($r.Y -lt $minY) { $minY = $r.Y }
    if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
    if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
  }
  if ($ws.Count -eq 0) { continue }
  $lines += [pscustomobject][ordered]@{
    text = $line.Text
    x = [int][math]::Round($minX)
    y = [int][math]::Round($minY)
    w = [int][math]::Round($maxX - $minX)
    h = [int][math]::Round($maxY - $minY)
    words = $ws
  }
}

$resultObj = [pscustomobject][ordered]@{
  ok = $true
  lang = $engine.RecognizerLanguage.LanguageTag
  imageWidth = [int]$decoder.PixelWidth
  imageHeight = [int]$decoder.PixelHeight
  lineCount = $lines.Count
  lines = $lines
}
$json = $resultObj | ConvertTo-Json -Depth 6 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
$stream.Dispose()
`;

const LINE_RE = /(?:\r?\n)/;

/** 脚本落盘（纯 ASCII，避免 PS 5.1 按 ANSI 读 UTF-8 出乱码）。 */
export function scriptPath() {
  const p = path.join(os.tmpdir(), 'dsh-phone-ocr.ps1');
  let cur = '';
  try {
    cur = fs.readFileSync(p, 'ascii');
  } catch {
    cur = '';
  }
  if (cur !== SCRIPT_BODY) fs.writeFileSync(p, SCRIPT_BODY, 'ascii');
  return p;
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, err: `spawn 失败：${e.message}`, ms: Date.now() - t0 });
      return;
    }
    const finish = (r) => {
      if (done) return;
      done = true;
      resolve({ ...r, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      finish({ ok: false, err: `OCR 超时（${timeoutMs}ms）`, stdout: stdout.slice(0, 400), timedOut: true });
    }, Math.max(1000, timeoutMs));
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
      if (stdout.length > 4_000_000) stdout = stdout.slice(0, 4_000_000);
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, err: `无法启动 powershell：${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ ok: true, code, stdout, stderr });
    });
  });
}

/**
 * 对一张本地 PNG 做 OCR。
 * @returns {Promise<{ok:boolean, lang?:string, width?:number, height?:number, lines?:Array, err?:string, ms:number}>}
 */
export async function ocrImage(pngPath, { lang = 'zh-Hans', timeoutMs = 20000 } = {}) {
  const sp = scriptPath();
  const outPath = path.join(os.tmpdir(), `dsh-phone-ocr-out-${Date.now()}.json`);
  const r = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', sp, '-Image', pngPath, '-Lang', lang, '-OutFile', outPath], timeoutMs);
  if (!r.ok) return { ok: false, err: r.err, ms: r.ms, timedOut: r.timedOut === true };
  let payload = '';
  try {
    payload = fs.readFileSync(outPath, 'utf8').trim();
  } catch {
    payload = '';
  }
  try {
    fs.unlinkSync(outPath);
  } catch {
    /* 忽略 */
  }
  if (!payload) {
    payload = String(r.stdout || '').trim().split(LINE_RE).map((x) => x.trim()).filter(Boolean).pop() ?? '';
  }
  if (!payload) {
    return { ok: false, err: `OCR 没有输出${r.stderr ? `：${String(r.stderr).slice(0, 300)}` : ''}`, ms: r.ms };
  }
  let j;
  try {
    j = JSON.parse(payload);
  } catch (e) {
    return { ok: false, err: `OCR 输出不是 JSON：${e.message} | ${payload.slice(0, 200)}`, ms: r.ms };
  }
  return {
    ok: true,
    lang: j.lang,
    width: j.imageWidth,
    height: j.imageHeight,
    lines: Array.isArray(j.lines) ? j.lines : [],
    lineCount: j.lineCount ?? (j.lines?.length ?? 0),
    ms: r.ms,
  };
}

/** 去掉所有空白：中文 OCR 常把每个字之间加空格，比对前必须归一。 */
export function squash(text) {
  return String(text ?? '').replace(/\s+/g, '');
}

/**
 * OCR 文本归一：全角→半角字符 + 常见同形字纠正。
 * 实测（2026-11-30，K40 游戏里）小字常有：`次數 5 ／ 10`（全角斜杠）、`10 ／ 10`、
 * `〇`/`O`/`0` 混读、`確認` 被读成 `確 認`（空白已由 squash 处理）。
 * 只影响"比对"，不改写返回给调用方的原文（展示仍用 OCR 原样，便于人眼核对）。
 */
const LOOKALIKE = { '〇': '0', 'Ｏ': 'O', 'ｏ': 'o', 'ｌ': 'l', 'Ｉ': 'I', '丨': 'l', '｜': 'l' };
export function normalizeOcrText(text) {
  let s = String(text ?? '');
  // 全角 ASCII（U+FF01..U+FF5E）→ 半角
  s = s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  // 全角空格 / 不间断空格一并当空白
  s = s.replace(/[\u3000\u00a0]/g, ' ');
  s = s.replace(/[〇ＯｏｌＩ丨｜]/g, (c) => LOOKALIKE[c] ?? c);
  return s;
}

/** 归一 + 去空白（比对用的规范形式）。 */
export function canon(text) {
  return squash(normalizeOcrText(text)).toLowerCase();
}

/** 在 OCR 结果里找包含 needle 的行（归一化后比对）。 */
export function findLines(lines, needle) {
  const n = canon(needle);
  if (!n) return [];
  return (lines ?? []).filter((l) => canon(l.text).includes(n));
}

/** 从一行里解出进度数字对，如 `次數 5 ／ 10` → {num:5, den:10}；解不出返回 null。 */
export function parseProgress(text) {
  const s = canon(text);
  const m = /(\d+)\s*\/\s*(\d+)/.exec(s);
  if (!m) return null;
  return { num: Number(m[1]), den: Number(m[2]), text: String(text ?? '') };
}

/** 多行并成一个外接框（用于"点这段文字所在的位置"）。 */
export function unionBox(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const l of lines) {
    x1 = Math.min(x1, l.x);
    y1 = Math.min(y1, l.y);
    x2 = Math.max(x2, l.x + l.w);
    y2 = Math.max(y2, l.y + l.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1, cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2) };
}

/** 编辑距离（Levenshtein，逐行滚动数组；中文按字符计）。 */
export function levenshtein(a, b) {
  const s = String(a ?? '');
  const t = String(b ?? '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array(t.length + 1);
  let cur = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) prev[j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[t.length];
}

/**
 * 容错找文本：中文 OCR 误读是常态（決戰→诀戰/法戰、活動→活勐、連線→連糹泉），
 * 所以除了"包含匹配"，还要在每行里滑动等长窗口算编辑距离。
 * 阈值随 needle 长度放宽：1 字的词只容 0 错，4 字容 1 错，10 字容 2 错。
 */
export function findLinesFuzzy(lines, needle, { maxDist = 1, maxRatio = 0.34 } = {}) {
  const n = canon(needle);
  if (!n) return [];
  const out = [];
  for (const l of lines ?? []) {
    const t = canon(l.text);
    if (!t) continue;
    if (t.includes(n)) {
      out.push({ ...l, distance: 0, exact: true, matched: t });
      continue;
    }
    if (t.length < n.length) {
      if (levenshtein(t, n) <= Math.max(0, maxDist)) out.push({ ...l, distance: levenshtein(t, n), exact: false, matched: t });
      continue;
    }
    const tol = n.length < 2 ? 0 : Math.min(maxDist, Math.max(1, Math.floor(n.length / 4) + 1));
    let best = Infinity;
    for (let i = 0; i + n.length <= t.length; i += 1) {
      const d = levenshtein(t.slice(i, i + n.length), n);
      if (d < best) best = d;
      if (best === 0) break;
    }
    if (best <= tol) out.push({ ...l, distance: best, exact: false, matched: t });
  }
  return out;
}

/**
 * 弹窗/面板按钮候选（按"最可能是主按钮"排序）。
 *
 * 为什么要有它：Unity 画布没有无障碍节点，点弹窗按钮只能靠坐标，而坐标是估的
 * —— 实测按"面板中心 + 固定偏移"点，两次都点空（弹窗吞点击、画面照样变）。
 * 改成"OCR 认出按钮文字 → 点它自己的框"后就不再依赖估出来的坐标。
 *
 * 排序：确认类（会推进流程的）优先，其次取消类；同类里"'更靠右下'优先"
 * —— Android 弹窗的主按钮惯例在右侧，底部弹层则在最下方。
 */
const CONFIRM_WORDS = ['確認', '確定', '确定', '完成', '開始', '开始', '领取', '領取', '全部領取', '继续', '繼續', '决定', '決定', '同意', '跳過', '跳过', '購買', '购买', '使用', '前往', '立即前往', '套用', '好', '下一頁', '下一步'];
const CANCEL_WORDS = ['取消', '关闭', '關閉', '返回', '稍後', '稍后', '否', '放棄', '放弃', '退出'];
const GENERIC_WORDS = ['是', '否', 'ok', 'OK'];

/** 按钮词表（导出给测试/文档用）。 */
export const BUTTON_WORDS = [...CONFIRM_WORDS, ...CANCEL_WORDS, ...GENERIC_WORDS];

export function findButtons(lines, { maxLen = 8, words = BUTTON_WORDS } = {}) {
  const dict = words.map((w) => ({ raw: w, key: canon(w) }));
  const arr = lines ?? [];
  // 屏幕宽度用行框最大右缘估计（用于"按钮更靠近屏幕水平中心"的排序）
  const screenW = arr.reduce((m, l) => Math.max(m, l.x + l.w), 0) || 1080;
  const out = [];
  for (const l of arr) {
    const t = canon(l.text);
    if (!t || t.length > maxLen) continue;
    let best = null;
    for (const d of dict) {
      if (!d.key) continue;
      // 1–2 字的泛用词（是/否/ok）只认精确相等，否则"這是說明文字"会被当成"是"按钮
      const ok = d.key.length <= 2
        ? t === d.key
        : (t === d.key || t.includes(d.key) || (d.key.includes(t) && t.length >= 2));
      if (ok && (!best || d.key.length > best.key.length)) best = d;
    }
    if (!best) continue;
    const confirm = CONFIRM_WORDS.some((w) => canon(w) === best.key);
    const cancel = CANCEL_WORDS.some((w) => canon(w) === best.key);
    out.push({
      text: l.text,
      word: best.raw,
      x: l.x,
      y: l.y,
      w: l.w,
      h: l.h,
      cx: Math.round(l.x + l.w / 2),
      cy: Math.round(l.y + l.h / 2),
      kind: confirm ? 'confirm' : cancel ? 'cancel' : 'generic',
      exact: t === best.key,
      priority: (confirm ? 2 : cancel ? 1 : 0) * 1e6 + (l.y + l.h) * 1000 + (l.x + l.w),
    });
  }
  // 排序：①确认类优先 ②词与按钮名完全相等优先（`全部領取` 优先于被拆读的 `領取`）
  //       ③更靠近屏幕水平中心的优先（弹窗主按钮居中，底栏按钮贴边）④越靠右下越优先
  out.sort((a, b) => {
    const kind = (b.kind === 'confirm' ? 2 : b.kind === 'cancel' ? 1 : 0) - (a.kind === 'confirm' ? 2 : a.kind === 'cancel' ? 1 : 0);
    if (kind) return kind;
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    const da = Math.abs(a.cx - screenW / 2);
    const db = Math.abs(b.cx - screenW / 2);
    if (Math.abs(da - db) > 40) return da - db;
    return b.priority - a.priority;
  });
  const kept = [];
  for (const it of out) {
    const dup = kept.find((k) => Math.abs(k.cx - it.cx) < 28 && Math.abs(k.cy - it.cy) < 20);
    if (dup) continue;
    kept.push(it);
  }
  return kept;
}