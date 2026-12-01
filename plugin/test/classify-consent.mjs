// 离线自测：统一失败分类（lib/classify.js）与敏感页同意（lib/consent.js）
// 全离线，不需要手机：node test\classify-consent.mjs
import * as CL from '../lib/classify.js';
import * as CS from '../lib/consent.js';

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`[PASS] ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail += 1;
    console.log(`[FAIL] ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

// ── classify ───────────────────────────────────────────────────────────────
const c1 = CL.classifyFailure({ secure: true });
ok('敏感页 → secure', c1.code === CL.FAILURE_CODES.SECURE && c1.retryable === false, c1.code);

const c2 = CL.classifyFailure({ locked: true });
ok('锁屏 → locked', c2.code === CL.FAILURE_CODES.LOCKED && c2.retryable === false, c2.code);

const c3 = CL.classifyFailure({ err: '要至少给 activity / text / desc 之一' });
ok('缺参数 → not-found(可重试)', c3.code === CL.FAILURE_CODES.NOT_FOUND && c3.retryable === true, c3.code);

const c4 = CL.classifyFailure({ verdict: 'assert-failed' });
ok('断言没过 → assert-failed(可重试)', c4.code === CL.FAILURE_CODES.ASSERT_FAILED && c4.retryable === true, c4.code);

const c5 = CL.classifyFailure({ stage: 'capture', err: 'x' });
ok('截图阶段失败 → capture-blocked', c5.code === CL.FAILURE_CODES.CAPTURE_BLOCKED, c5.code);

const c6 = CL.classifyFailure({ err: 'could not get idle state' });
ok('idle 超时 → timeout(可重试)', c6.code === CL.FAILURE_CODES.TIMEOUT && c6.retryable === true, c6.code);

const c7 = CL.classifyFailure({ err: 'java.lang.NullPointerException: Attempt to get length of null array' });
ok('adb 空指针 → adb-error', c7.code === CL.FAILURE_CODES.ADB, c7.code);

const c8 = CL.classifyFailure({ canvas: true });
ok('画布屏 → canvas-thin', c8.code === CL.FAILURE_CODES.CANVAS, c8.code);

const c9 = CL.classifyFailure({ err: 'inaccessible or not found' });
ok('参数拼错 → adb-error（不是 not-found）', c9.code === CL.FAILURE_CODES.ADB, c9.code);

const c10 = CL.classifyFailure({});
ok('无信息 → unknown 且不可重试', c10.code === CL.FAILURE_CODES.UNKNOWN && c10.retryable === false, c10.code);

const line = CL.failureLine(c1);
ok('failureLine 含失败类型/建议', /失败类型/.test(line) && /建议/.test(line) && line.length > 10, line.slice(0, 40));

const c11 = CL.classifyFailure({ err: 'topActivity failed: device offline' });
ok('设备离线 → adb-error', c11.code === CL.FAILURE_CODES.ADB, c11.code);

// ── withRetry ──────────────────────────────────────────────────────────────
let calls = 0;
const rRetry = await CL.withRetry(async () => {
  calls += 1;
  if (calls < 3) return { ok: false, failure: CL.classifyFailure({ err: '没找到入口' }) };
  return { ok: true, value: `第 ${calls} 次成功` };
}, { attempts: 3, delayMs: 5 });
ok('可重试的失败会重试直到成功', rRetry.ok === true && calls === 3, `calls=${calls}`);

let calls2 = 0;
const rNo = await CL.withRetry(async () => {
  calls2 += 1;
  return { ok: false, failure: CL.classifyFailure({ secure: true }) };
}, { attempts: 5, delayMs: 5 });
ok('不可重试的失败只试一次', rNo.ok === false && calls2 === 1 && rNo.gaveUp === 'not-retryable', `calls=${calls2}`);

// ── consent ────────────────────────────────────────────────────────────────
const serial = 'UNIT-TEST-0001';
CS.clearConsent(serial);

ok('levelOf: danger-full-access → full', CS.levelOf('danger-full-access') === 'full', CS.levelOf('danger-full-access'));
ok('levelOf: workspace-write → other', CS.levelOf('workspace-write') === 'other', CS.levelOf('workspace-write'));
ok('levelOf: undefined → other', CS.levelOf(undefined) === 'other', CS.levelOf(undefined));

const A = { perm: 'danger-full-access', scope: 'sess-A' };
ok('full 权限、未授权过 → 需要问', CS.consentNeeded(serial, A).needed === true);
CS.noteGranted(serial, A);
ok('full 权限已授权 → 同一对话不再问', CS.consentNeeded(serial, A).needed === false);
ok('换一个对话（scope 不同）→ 重新问', CS.consentNeeded(serial, { perm: 'danger-full-access', scope: 'sess-B' }).needed === true);

const O = { perm: 'workspace-write', scope: 'sess-A' };
ok('other 权限 → 每次都问', CS.consentNeeded(serial, O).needed === true);
CS.noteAsked(serial, O);
ok('other 权限的"问过"被记账', (CS.loadConsent(serial).scopes['sess-A']?.['other:asked']?.count ?? 0) >= 1);

CS.clearConsent(serial);
ok('清空之后 full 权限又要问', CS.consentNeeded(serial, A).needed === true);
ok('清空之后文件不存在', CS.loadConsent(serial).exists === false);

const ask = CS.askText('full');
ok('询问文案说明"截图必为 0 字节"', /0 字节/.test(ask) && /无障碍/.test(ask), ask.split('\n')[0].slice(0, 30));

// ── 收尾 ───────────────────────────────────────────────────────────────────
CS.clearConsent(serial);
console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
if (fail > 0) process.exit(1);