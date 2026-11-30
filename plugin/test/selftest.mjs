#!/usr/bin/env node
/**
 * test/selftest.mjs — dsh-phone 的验收自测（不依赖宿主，直接跑 lib/ 里的原语）。
 *
 * 验收项（与目标指令一一对应）：
 *   1. adb 可发现、设备可解析（多台不猜）
 *   2. 状态可读（前台 Activity / 亮屏锁屏 / 版本 / 尺寸）
 *   3. 无障碍树可解析，能"上溯可点击祖先"点中目标
 *   4. 打开 B站 → 点开一条视频 → **真的在播**（两帧差分，不依赖 MediaSession）
 *   5. 全程不抢本机前台：起点/终点前台窗口标题一致（用 Win32 GetForegroundWindow 取证）
 *   6. 熄屏/锁屏返回 LOCKED（不盲点）
 *   7. 中文输入不可用时给深链替代（断言 phone_type 拒绝 + 给 alternatives）
 *   8. 结束清理手机侧临时文件
 *
 * 用法：
 *   node test/selftest.mjs                 # 用主设备跑全套
 *   node test/selftest.mjs --device 704ad12
 *   node test/selftest.mjs --skip-bili     # 只跑离线/基础项
 *   node test/selftest.mjs --keep          # 不清理临时文件
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findAdbAsync, listDevices, resolveSerial, shell } from '../lib/adb.js';
import * as D from '../lib/device.js';
import { parseUi, findNodes, resolveClickTarget } from '../lib/ui.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PATCH = fs.readFileSync(path.join(HERE, '..', 'cordis.patch.yml'), 'utf8');
const PRIMARY = /primarySerial:\s*"?([\w.:]+)"?/.exec(PATCH)?.[1] ?? null;

const argv = process.argv.slice(2);
const arg = (flag, def = null) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const has = (flag) => argv.includes(flag);

const results = [];
const skipped = [];
function skip(id, name, why) {
  skipped.push({ id, name, why });
  console.log(`[SKIP] ${id} ${name} — ${why}`);
}
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${id} ${name}${detail ? ` — ${detail}` : ''}`);
}

function psExec(command) {
  return new Promise((resolve) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      windowsHide: true,
    });
    let out = '';
    p.stdout.on('data', (b) => {
      out += b.toString('utf8');
    });
    p.on('close', () => resolve(out.trim()));
    p.on('error', () => resolve(''));
  });
}

/**
 * 取本机前台窗口信息（Win32 P/Invoke）：hwnd / pid / 进程名 / 标题。
 *
 * 为什么需要进程名：只比标题会误报——用户自己在测试期间切个浏览器标签页，
 * 标题就变了，看上去像"我们抢了前台"。我们只在自己的进程（node/powershell/adb）
 * 拿到前台时才算失败。
 */
async function foregroundInfo() {
  const script = [
    'Add-Type -Namespace W -Name Api -MemberDefinition \'[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(System.IntPtr h, out int pid); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);\'',
    '$h=[W.Api]::GetForegroundWindow(); $fgpid=0; [void][W.Api]::GetWindowThreadProcessId($h,[ref]$fgpid)',
    '$sb=New-Object System.Text.StringBuilder 512; [void][W.Api]::GetWindowText($h,$sb,512)',
    '$pr=Get-Process -Id $fgpid -ErrorAction SilentlyContinue',
    '[pscustomobject]@{ hwnd=$h.ToInt64(); pid=$fgpid; name=($pr.ProcessName); title=$sb.ToString() } | ConvertTo-Json -Compress',
  ].join('; ');
  const raw = await psExec(script);
  try {
    return JSON.parse(raw);
  } catch {
    return { hwnd: 0, pid: 0, name: '', title: raw };
  }
}

async function main() {
  console.log('== dsh-phone 自测 ==');
  const skipBili = has('--skip-bili');
  const keep = has('--keep');

  const fgStart = await foregroundInfo();
  console.log(`本机前台（起点）：${fgStart?.name ?? '?'}:「${(fgStart?.title ?? '(取不到)').slice(0, 60)}」`);

  // 1. adb 与设备
  let adb;
  try {
    adb = await findAdbAsync();
    record(1, '找到 adb', true, adb);
  } catch (e) {
    record(1, '找到 adb', false, String(e?.message ?? e));
    return finish();
  }
  const devices = await listDevices(adb);
  const want = arg('--device') ?? PRIMARY ?? undefined;
  let serial;
  try {
    const resolved = await resolveSerial(adb, want, { primarySerial: PRIMARY ?? undefined });
    serial = resolved.serial;
    record(2, '解析设备', true, `${serial}（${resolved.device.model || '?'}） 共 ${devices.length} 台`);
  } catch (e) {
    record(2, '解析设备', false, String(e?.message ?? e));
    return finish();
  }

  // 2. 状态
  let state;
  try {
    state = await D.deviceState(adb, serial);
    const okState = Boolean(state.model && state.sdk);
    record(3, '读状态', okState, `${state.model} Android ${state.android}/${state.sdk} ${state.size} ${state.locked ? 'LOCKED' : '已亮屏'} 前台 ${state.topActivity || '?'}`);
  } catch (e) {
    record(3, '读状态', false, String(e?.message ?? e));
  }

  // 3. UI 树 + 可点击祖先
  try {
    const dump = await D.uiDump(adb, serial);
    const clickables = dump.nodes.filter((n) => n.clickable);
    const withText = dump.nodes.find((n) => n.text && !n.clickable);
    let ancestorOk = null;
    if (withText) {
      const target = resolveClickTarget(dump.nodes, withText);
      ancestorOk = target !== withText ? '上溯到可点击祖先' : '节点自身可点';
    }
    record(4, '解析 UI 树', dump.ok && dump.nodes.length > 0, `${dump.nodes.length} 节点 / ${clickables.length} 可点 ${ancestorOk ? `｜${ancestorOk}` : ''} ${dump.ms}ms`);
  } catch (e) {
    record(4, '解析 UI 树', false, String(e?.message ?? e));
  }

  // 4. 中文输入必须被拒 + 给替代
  try {
    const r = await D.typeText(adb, serial, '中文测试');
    record(5, '中文输入拒绝并给替代', r.ok === false && r.reason === 'cjk-unsupported' && (r.alternatives?.length ?? 0) > 0, r.err);
  } catch (e) {
    record(5, '中文输入拒绝并给替代', false, String(e?.message ?? e));
  }

  // 5. 熄屏/锁屏必须报 LOCKED（会真的把手机锁上，默认跳过；--lock-test 才跑）
  if (has('--lock-test')) {
    try {
      await shell(adb, serial, 'input keyevent KEYCODE_SLEEP', { timeoutMs: 10000 });
      await D.sleep(1200);
      const asleep = await D.deviceState(adb, serial);
      await shell(adb, serial, 'input keyevent KEYCODE_WAKEUP', { timeoutMs: 10000 });
      await D.sleep(900);
      const awake = await D.deviceState(adb, serial);
      record(6, '熄屏时返回 LOCKED', asleep.locked === true, `sleep→locked=${asleep.locked}（${asleep.wakefulness}） 唤醒后 locked=${awake.locked}（有 PIN 时仍为 true）`);
    } catch (e) {
      record(6, '熄屏时返回 LOCKED', false, String(e?.message ?? e));
    }
  } else {
    console.log('[SKIP] 6 熄屏返回 LOCKED（--lock-test 才跑：跑完手机会停在锁屏，需要重新解锁）');
  }

  // 6. B站端到端
  if (!skipBili) {
    const preState = await D.deviceState(adb, serial);
    if (preState.locked) {
      skip('7-10', 'B站端到端', '设备当前锁屏，解锁后重跑');
    } else try {
      const pkg = 'tv.danmaku.bili';
      const open = await D.openApp(adb, serial, pkg);
      if (!open.ok) {
        record(7, '打开 B站', false, open.err || open.out);
      } else {
        record(7, '打开 B站', true, `${open.ms}ms → ${open.topActivity}`);
        await D.waitFor(adb, serial, { activity: 'bili', timeoutMs: 12000 });
        await D.sleep(1500);

        // B站 可能停在任何 tab（我的/直播/…）。实测：**按一次 BACK 就回到首页 feed**，
        // 底部导航 desc 形如「首页,5之1,标签」且可点区只有 8px 高，直接点它往往无效。
        // 所以用「BACK 直到 UI 树里出现 desc 以『视频』开头的卡片」这条更硬的路。
        // 回到首页 feed。实测：
        //   - 「我的」tab 按一次 BACK 就回 feed；
        //   - 详情页按一次 BACK 也回 feed；
        //   - 但 BACK 按多了会直接退出 B站（前台变成 Launcher），那时必须重新拉起。
        // 判据用"UI 树里出现真视频卡（desc 以『视频,』开头且带观看/弹幕/时长）"，而不是看 Activity 名。
        const isRealCard = (n) => /^视频,/.test(n.desc || '') && /观看|弹幕|时长/.test(n.desc || '');
        let feedReady = false;
        for (let i = 0; i < 5 && !feedReady; i += 1) {
          const probe = await D.uiDump(adb, serial);
          feedReady = Boolean(probe.ok && probe.nodes.some(isRealCard));
          if (feedReady) break;
          const top = await D.topActivity(adb, serial);
          const act = top?.activity ?? '';
          if (!/bili/i.test(act)) {
            await D.openApp(adb, serial, 'tv.danmaku.bili');
            await D.sleep(1600);
          } else {
            await D.key(adb, serial, 'back');
            await D.sleep(1300);
          }
        }

        // 有些 tab（实测「追番」）里没有 desc 以「视频,」开头的卡，BACK 也未必回 feed。
        // 可靠做法：直接点顶部 tab「推薦」——它是真可点的大区域（实测 [183,234 146x99]，
        // desc 形如「推薦,6之2,标签」），而底部「首页」标签只有 8px 高，别去点它。
        if (!feedReady) {
          for (let i = 0; i < 3 && !feedReady; i += 1) {
            const probe = await D.uiDump(adb, serial);
            if (probe.ok) {
              const tab = probe.nodes.find((n) => n.clickable && /推薦|推荐/.test(n.desc || ''));
              if (tab) {
                const t = await D.tapPoint(adb, serial, tab.cx, tab.cy);
                if (t.locked) break;
              }
            }
            await D.sleep(1500);
            const again = await D.uiDump(adb, serial);
            feedReady = Boolean(again.ok && again.nodes.some(isRealCard));
          }
        }
        // 首页找一张**真视频**卡片：实测真卡的 desc 形如
        //   「视频,<标题>,6.9万观看,40弹幕,时长2分钟34秒,UP主…」
        // 而广告/活动卡只有「视频,<标题>」没有观看数，点它不会进 detail。
        // 判据：desc 以「视频,」开头且含「观看」或「弹幕」或「时长」；再按面积从大到小试。
        let tapped = null;
        for (let attempt = 1; attempt <= 4 && !tapped; attempt += 1) {
          const dump = await D.uiDump(adb, serial);
          if (!dump.ok) {
            await D.sleep(1200);
            continue;
          }
          const real = dump.nodes
            .filter((n) => n.clickable && isRealCard(n) && n.area > 0)
            .sort((x, y) => y.area - x.area);
          const card = real[attempt - 1] ?? real[0];
          if (!card) {
            await D.sleep(1200);
            continue;
          }
          const t1 = await D.tapPoint(adb, serial, card.cx, card.cy);
          if (t1.locked) break;
          await D.sleep(1500);
          const after = await D.topActivity(adb, serial);
          const act = after?.activity ?? '';
          if (/detail/i.test(act)) {
            tapped = { desc: (card.desc || '').slice(0, 48), x: card.cx, y: card.cy, attempt, at: act };
          } else {
            // 没进详情页就回退一步，换下一张
            await D.key(adb, serial, 'back');
            await D.sleep(1000);
          }
        }
        record(8, '点开一条视频', Boolean(tapped), tapped ? `${tapped.desc} @(${tapped.x},${tapped.y}) → ${tapped.at}` : '首页没找到真视频卡（或点了都不跳 detail）');
        if (tapped) {
          record(9, '进入详情页', /detail/i.test(tapped.at ?? ''), tapped.at);
          // 详情页默认是暂停的。实测播放器区域是顶部一块 FrameLayout
          //（K40 上是 [0,80]-[1080,688]），**点它中心**才开播；
          // 早先写死 0.3×屏高 = 720，正好落在播放器下方的内容区，永远点不中。
          const size = (state?.size ?? '1080x2400').split('x').map(Number);
          let playerBox = { x1: 0, y1: 80, x2: size[0], y2: Math.round(size[1] * 0.29) };
          try {
            const dd = await D.uiDump(adb, serial);
            // ⚠️ 必须排除"整窗根节点"（[0,0]-[1080,2276] 也满足"顶部大块"），
            // 否则算出的点击点是屏幕中部的内容区(540,1138)，永远点不中播放器。
            const screenArea = size[0] * size[1];
            const cand = dd.ok
              ? dd.nodes
                .filter((n) => n.area > 0 && n.area < screenArea * 0.5
                  && n.y1 < size[1] * 0.15 && n.y2 > size[1] * 0.2 && n.w > size[0] * 0.8)
                .sort((x, y) => y.area - x.area)[0]
              : null;
            if (cand) playerBox = { x1: cand.x1, y1: cand.y1, x2: cand.x2, y2: cand.y2 };
          } catch { /* 用默认框 */ }
          const px = Math.round((playerBox.x1 + playerBox.x2) / 2);
          const py = Math.round((playerBox.y1 + playerBox.y2) / 2);

          // ⚠️ 只点一次，然后**连续探测多轮**再决定是否补点：
          // 之前每轮都补点，缓冲期（1–3s）里探到 0 就又点一下，正好把刚起来的播放按成暂停。
          let motion = null;
          for (let round = 0; round < 2; round += 1) {
            await D.tapPoint(adb, serial, px, py);
            await D.sleep(2200);
            for (let poll = 0; poll < 5; poll += 1) {
              motion = await D.motionProbe(adb, serial, { gapMs: 1200, threshold: 2.0 });
              if (motion.ok) break;
              await D.sleep(900);
            }
            if (motion?.ok) break;
          }
          record(10, '视频真的在播（帧间差分）',
            motion?.ok === true,
            motion ? `运动量 ${Number(motion.score).toFixed(2)} / 阈值 ${motion.threshold}（${motion.w}x${motion.h}，${motion.ms}ms）` : '探测失败');
          await shell(adb, serial, 'input keyevent KEYCODE_BACK', { timeoutMs: 10000 });
        }
      }
    } catch (e) {
      record(7, 'B站端到端', false, String(e?.message ?? e));
    }
  } else {
    console.log('[SKIP] 7-10 B站端到端（--skip-bili）');
  }

  // 6.5 锁屏守卫：纯判定 + 真机实测
  try {
    const pureOk =
      D.isLockedState({ locked: true }) === true &&
      D.isLockedState({ locked: false }) === false &&
      D.isLockedState(null) === false;
    const live = await D.lockGate(adb, serial, {});
    const liveOk = live === null || live.reason === 'LOCKED';
    record(13, '锁屏守卫：熄屏/锁屏一律拒绝动手', pureOk && liveOk,
      pureOk
        ? (live === null ? '当前已解锁 → 守卫放行' : '当前锁屏 → 守卫返回 LOCKED')
        : '纯判定逻辑不对');
  } catch (e) {
    record(13, '锁屏守卫：熄屏/锁屏一律拒绝动手', false, String(e?.message ?? e));
  }

  // 6.6 滑动：机器=1 段直线，拟人=3–5 段带弯；两种都要真的把画面推动
  //     （这里曾经 `for (const p of segments)` 直接迭代 swipeSegments 的返回对象，
  //      报 "segments is not iterable" —— 所有滑动都挂，而当时没有这条用例。）
  try {
    const stSwipe = await D.deviceState(adb, serial);
    const screen = stSwipe?.size ?? '1080x2400';
    const fp = async () => {
      const d = await D.uiDump(adb, serial);
      return d.ok ? `${d.nodes.length}:${d.nodes.map((n) => (n.desc || n.text || n.cls).slice(0, 16)).join('|')}` : '';
    };
    const before = await fp();
    const machine = await D.swipe(adb, serial, screen, { direction: 'up', durationMs: 300, human: false });
    await D.sleep(700);
    const mid = await fp();
    const human = await D.swipe(adb, serial, screen, { direction: 'down', durationMs: 320, human: true });
    await D.sleep(700);
    const after = await fp();
    const machineOk = machine.ok === true && machine.segments === 1 && machine.bend === false;
    const humanOk = human.ok === true && human.segments >= 3 && human.segments <= 5 && human.bend === true;
    const movedOk = before !== mid && mid !== after;
    record(14, '滑动：机器 1 段 / 拟人 3–5 段带弯，且画面真的动',
      machineOk && humanOk && movedOk,
      `机器 ${machine.segments} 段/${machine.ms}ms，拟人 ${human.segments} 段/${human.ms}ms，画面变化=${movedOk}`);
  } catch (e) {
    record(14, '滑动：机器 1 段 / 拟人 3–5 段带弯，且画面真的动', false, String(e?.message ?? e));
  }

  // 7. 前台没被抢：只在自己进程拿到前台时才算失败
  //    （用户测试期间自己切换浏览器标签页导致的标题变化不背锅——上一版就是这么误报的）。
  // 15. 息屏托管：进入后亮度 0 且系统醒着（看起来灭、其实可操作），退出后原样还原
  try {
    const baseB = await D.readDisplayBaseline(adb, serial);
    const onH = await D.headlessOn(adb, serial, { mode: 'dim' });
    const uiH = await D.uiDump(adb, serial);
    const offH = await D.headlessOff(adb, serial);
    const back = Number(offH.current?.brightness);
    const okH = onH.ok === true
      && String(onH.verify?.current?.brightness) === '0'
      && onH.verify?.awake === true
      && uiH.ok === true
      && offH.ok === true
      // 自动亮度开着时还原值会随环境光漂（实测 672↔680），只要求"回到非 0 且模式一致"
      && Number.isFinite(back) && back > 0
      && String(offH.current?.mode) === String(baseB.mode);
    record(15, '息屏托管：屏幕变黑但仍可读屏，退出后还原', okH,
      `亮度 ${onH.verify?.current?.brightness}→${offH.current?.brightness}（基线 ${baseB.brightness}）、awake=${onH.verify?.awake}、托管中读屏=${uiH.nodes?.length ?? 0} 节点、还原=${offH.ok}`);
  } catch (e) {
    record(15, '息屏托管：屏幕变黑但仍可读屏，退出后还原', false, String(e?.message ?? e));
  }

  const fgAfter = await foregroundInfo();
  const OURS = new Set(['node', 'powershell', 'pwsh', 'adb', 'cmd', 'conhost', 'windowsterminal', 'wt']);
  const stolen = Boolean(fgAfter && OURS.has(String(fgAfter.name || '').toLowerCase()));
  const sameWindow = Boolean(fgAfter && fgStart && fgAfter.hwnd === fgStart.hwnd);
  record(11, '不抢本机前台', !stolen,
    `${sameWindow ? '同一窗口' : '窗口变了但不在我们进程上'}｜终点 ${fgAfter?.name ?? '?'}:「${(fgAfter?.title ?? '').slice(0, 40)}」`);

  // 8. 清理
  if (!keep) {
    try {
      const c = await D.cleanup(adb, serial);
      record(12, '清理临时文件', true, `${c.removed.length} 项`);
    } catch (e) {
      record(12, '清理临时文件', false, String(e?.message ?? e));
    }
  } else {
    console.log('[SKIP] 12 清理（--keep）');
  }

  return finish();
}

function finish() {
  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
  if (fail > 0) {
    console.log('失败项：');
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.id} ${r.name}: ${r.detail ?? ''}`);
  }
  if (skipped.length) {
    console.log('跳过项：');
    for (const k of skipped) console.log(`  - ${k.id} ${k.name}: ${k.why}`);
  }
  process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error(`自测崩了：${e?.stack ?? e}`);
  process.exitCode = 2;
});