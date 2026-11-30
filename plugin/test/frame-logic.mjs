// 坐标帧/校验/超时语义的自测（纯逻辑 + 少量真机）。
// 对应的用户反馈：横屏时 phone_tap 用自然尺寸会全部点空，且工具还回"已点"。
import { findAdbAsync, shell } from 'file:///D:/deepseek/project/dsh-phone/lib/adb.js';
import * as D from 'file:///D:/deepseek/project/dsh-phone/lib/device.js';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`[PASS] ${name}`);
  } else {
    fail += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    console.log(`[FAIL] ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

// ── 1–4：纯逻辑 ─────────────────────────────────────────────────────────
const fiLandscape = { ok: true, natural: '1080x2400', frame: '2400x1080', frameW: 2400, frameH: 1080, rotation: 1 };
ok('1 横屏：竖屏坐标被拒（这是"全点空"的根因）', D.checkPoint(fiLandscape, 500, 2000).ok === false,
  JSON.stringify(D.checkPoint(fiLandscape, 500, 2000)).slice(0, 120));
ok('2 横屏：帧坐标通过', D.checkPoint(fiLandscape, 1500, 500).ok === true);
ok('3 负数/越界一律拒', D.checkPoint(fiLandscape, -1, 10).ok === false && D.checkPoint(fiLandscape, 2400, 10).ok === false);
ok('4 读不到帧尺寸时拒绝盲点', D.checkPoint({ ok: false }, 10, 10).ok === false);
ok('5 指纹差：相同为 0，不同为正，长度不符为 null',
  D.sigDistance({ ok: true, sig: [0, 0, 0] }, { ok: true, sig: [0, 0, 0] }) === 0
  && (D.sigDistance({ ok: true, sig: [0, 0, 0] }, { ok: true, sig: [9, 9, 9] }) ?? 0) > 0
  && D.sigDistance({ ok: true, sig: [0] }, { ok: true, sig: [0, 0] }) === null);

// ── 6+：真机 ────────────────────────────────────────────────────────────
const adb = await findAdbAsync();
const serial = '23cddc72';
const fi = await D.frameInfo(adb, serial);
ok('6 真机 frameInfo 可用', fi.ok === true, fi.err ?? '');
// 旋转感知：rotation 偶数时 frame === natural，奇数时宽高互换（横屏）
const expectFrame = fi.ok && (fi.rotation % 2 === 1 ? `${fi.naturalH}x${fi.naturalW}` : fi.natural);
ok('7 frameInfo 的帧与 rotation 一致', fi.ok && fi.frame === expectFrame, `${fi.frame} vs 期望 ${expectFrame}（natural ${fi.natural} rot=${fi.rotation}）`);
const fi2 = await D.frameInfo(adb, serial);
ok('8 frameInfo 命中缓存', fi2.cached === true);

const st = await D.deviceState(adb, serial);
ok('9 deviceState 报帧/自然/旋转', typeof st.size === 'string' && st.size === st.frame && typeof st.rotation === 'number' && Boolean(st.naturalSize),
  `size=${st.size} frame=${st.frame} natural=${st.naturalSize} rot=${st.rotation}`);

const badTap = await D.tapPoint(adb, serial, 99999, 99999);
ok('10 越界 tap 被拒并说清原因', badTap.ok === false && /超出当前画面/.test(badTap.err ?? ''), badTap.err ?? '');

const goodTap = await D.tapPoint(adb, serial, Math.round(st.frame.split('x')[0] / 2), Math.round(st.frame.split('x')[1] / 2), { verify: true });
ok('11 合法 tap 带 verify 返回 changed/delta', goodTap.ok === true && typeof goodTap.changed === 'boolean',
  `changed=${goodTap.changed} delta=${goodTap.delta}`);

const badSwipe = await D.swipe(adb, serial, undefined, { fromX: 10, fromY: 10, toX: 10, toY: 99999 });
ok('12 越界滑动被拒', badSwipe.ok === false && /超出当前画面/.test(badSwipe.err ?? ''), badSwipe.err ?? '');

const launched = await D.openApp(adb, serial, 'com.android.settings');
ok('13 openApp 解析出真实组件再启动', launched.ok === true && /^[\w.]+\/[\w.$]+$/.test(launched.component ?? ''),
  `component=${launched.component} top=${launched.topActivity}`);

const bogus = await D.openApp(adb, serial, 'com.definitely.not.installed.app');
ok('14 没有入口的包直接报错（不再 monkey 乱撞）', bogus.ok === false && /找不到/.test(bogus.err ?? ''), (bogus.err ?? '').slice(0, 100));

const t0 = Date.now();
const slow = await shell(adb, serial, 'sleep 6; echo done', { timeoutMs: 1500 });
ok('15 shell 超时：标出 timedOut、code=null、不假装没输出',
  slow.timedOut === true && slow.code === null,
  `timedOut=${slow.timedOut} code=${slow.code} ms=${Date.now() - t0} out=${JSON.stringify(slow.out).slice(0, 40)}`);

console.log(`\n== 坐标/超时自测：${pass} PASS / ${fail} FAIL ==`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
}
process.exitCode = fail === 0 ? 0 : 1;