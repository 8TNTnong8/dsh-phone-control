/**
 * classify.js — 统一失败语义（"这次失败到底是什么性质"）。
 *
 * 背景：到 2026-12-02，各工具各返回各的（`stage`/`verdict`/`err`/`ok:false`），
 * 调用方（以及模型）要读好几个字段才能判断"该重试、该换路、还是该问人"。
 * 这里把判定集中到一处：**给任何失败一个 code + 可重试性 + 一句人话建议**。
 *
 * 设计约束（踩过的坑）：
 *   - "读不到"和"没找到"必须分开（`capture-blocked` / `secure` 不是 `not-found`）；
 *   - 锁定、无设备、权限这类**不是靠重试能解决**的，`retryable:false`；
 *   - 这里只做分类，不做动作。重试策略由调用方决定（见 `withRetry`）。
 */

export const FAILURE_CODES = {
  NOT_FOUND: 'not-found',
  ASSERT_FAILED: 'assert-failed',
  CAPTURE_BLOCKED: 'capture-blocked',
  SECURE: 'secure',
  LOCKED: 'locked',
  NO_DEVICE: 'no-device',
  ADB: 'adb-error',
  TIMEOUT: 'timeout',
  CANVAS: 'canvas-thin',
  KEYBOARD: 'keyboard-overlap',
  PERMISSION: 'permission-denied',
  UNKNOWN: 'unknown',
};

const SUGGESTION = {
  [FAILURE_CODES.NOT_FOUND]: '换词/换区域再找（region 收敛到列表区），或用 phone_ui 看这页到底有哪些控件',
  [FAILURE_CODES.ASSERT_FAILED]: '动作发出去了但没看到预期结果：先确认同一个字是不是在输入框/标题里也有；同名多处用 index/region 收敛',
  [FAILURE_CODES.CAPTURE_BLOCKED]: '结果无法判定，不要重试：先修好截图/OCR（见 stage），或改用无障碍树（phone_ui/phone_tap_text）',
  [FAILURE_CODES.SECURE]: '这页被 FLAG_SECURE 挡住，adb 截不到：只能用无障碍树（phone_ui/phone_tap_text），不要指望截图或 OCR',
  [FAILURE_CODES.LOCKED]: '设备锁屏了：先问用户要解锁，或 phone_tap 上划 + 输入密码（需要用户允许）',
  [FAILURE_CODES.NO_DEVICE]: '没有连接设备或序列号不对：先 phone_devices 确认，再用 serial 指定',
  [FAILURE_CODES.ADB]: 'adb 本身出错：先 phone_diag 自检（路径/守护进程/授权），不要连续重试同一个命令',
  [FAILURE_CODES.TIMEOUT]: '等超时了：确认这页是不是一直在动（动画/轮播），拆步骤或延长超时再试',
  [FAILURE_CODES.CANVAS]: '画布类界面（Unity/WebView）树里没有细节点：用 OCR 路径（phone_find/phone_find pick:button），别指望节点',
  [FAILURE_CODES.KEYBOARD]: '键盘挡住了目标：先 phone_key back 收键盘，或者点别处让它失焦，再重新定位',
  [FAILURE_CODES.PERMISSION]: '缺权限/没授权：敏感页需要用户同意（allowSecure），其它情况问用户',
  [FAILURE_CODES.UNKNOWN]: '先看 err 原文；连续两次同样的失败就换方法，不要第三次重试',
};

const RETRYABLE = new Set([
  FAILURE_CODES.NOT_FOUND,
  FAILURE_CODES.ASSERT_FAILED,
  FAILURE_CODES.TIMEOUT,
]);

/**
 * 判定一次失败的性质。
 *
 * @param {object} input
 * @param {string} [input.err]       原始错误文本
 * @param {string} [input.stage]     capture / ocr / ok / tap / find / read
 * @param {string} [input.verdict]   asserted / changed-only / assert-failed / capture-blocked / no-op
 * @param {boolean}[input.secure]    截图被 FLAG_SECURE 挡住
 * @param {boolean}[input.locked]    设备锁屏
 * @param {boolean}[input.noDevice]
 * @param {boolean}[input.keyboard]  目标落在键盘区
 * @param {boolean}[input.canvas]    画布类界面（树薄）
 * @param {Array}  [input.tries]     多段尝试记录（[{via, ok, err, ...}]）
 * @param {string} [input.code]      调用方已知的明确 code
 * @returns {{code:string, retryable:boolean, reason:string, suggestion:string, from:string}}
 */
export function classifyFailure(input = {}) {
  const err = String(input.err ?? '');
  const stage = String(input.stage ?? '');
  const verdict = String(input.verdict ?? '');
  const tries = Array.isArray(input.tries) ? input.tries : [];

  let code = input.code ?? null;
  let reason = '';
  let from = 'arg';

  if (!code && input.secure === true) { code = FAILURE_CODES.SECURE; reason = '截图 0 字节/secure'; from = 'secure'; }
  if (!code && input.locked === true) { code = FAILURE_CODES.LOCKED; reason = '设备锁屏/熄屏'; from = 'locked'; }
  if (!code && input.noDevice === true) { code = FAILURE_CODES.NO_DEVICE; reason = '没有可用设备'; from = 'noDevice'; }
  if (!code && input.keyboard === true) { code = FAILURE_CODES.KEYBOARD; reason = '键盘覆盖了目标'; from = 'keyboard'; }
  if (!code && input.canvas === true) { code = FAILURE_CODES.CANVAS; reason = '无障碍树里没有细节点'; from = 'canvas'; }
  if (!code && verdict === 'capture-blocked') { code = FAILURE_CODES.CAPTURE_BLOCKED; reason = '截图/OCR 不可用，结果无法判定'; from = 'verdict'; }
  if (!code && verdict === 'assert-failed') { code = FAILURE_CODES.ASSERT_FAILED; reason = '点了但断言没过'; from = 'verdict'; }
  if (!code && stage === 'capture') { code = FAILURE_CODES.CAPTURE_BLOCKED; reason = '截图失败'; from = 'stage'; }
  if (!code && stage === 'ocr') { code = FAILURE_CODES.CAPTURE_BLOCKED; reason = 'OCR 不可用'; from = 'stage'; }

  if (!code) {
    if (/锁屏|lock ?screen|LockPattern|locked/i.test(err)) { code = FAILURE_CODES.LOCKED; reason = '看起来锁屏了'; from = 'err'; }
    // adb / 命令行层面的错误要排在"没找到"前面：
    // 例如 "inaccessible or not found" 是 shell 参数拼错，不是"页面上没这个文字"（2026-12-02 实测踩到）。
    else if (/inaccessible|NullPointerException|daemon|unauthorized|device offline/i.test(err)) { code = FAILURE_CODES.ADB; reason = 'adb / 命令行报错'; from = 'err'; }
    else if (/没有可用设备|no device|more than one device|序列号/i.test(err)) { code = FAILURE_CODES.NO_DEVICE; reason = '设备/序列号问题'; from = 'err'; }
    else if (/secure|截图是空的|0 字节/i.test(err)) { code = FAILURE_CODES.SECURE; reason = '截图被挡住（FLAG_SECURE）'; from = 'err'; }
    else if (/键盘|keyboard|keytop|遮挡/i.test(err)) { code = FAILURE_CODES.KEYBOARD; reason = '键盘遮挡'; from = 'err'; }
    else if (/超时|timeout|timed ?out|could not get idle|idle state/i.test(err)) { code = FAILURE_CODES.TIMEOUT; reason = '等待超时'; from = 'err'; }
    else if (/没有匹配的节点|not found|没找到|都失败了|没有可点的祖先|要至少给/i.test(err)) { code = FAILURE_CODES.NOT_FOUND; reason = '没找到目标 / 缺参数'; from = 'err'; }
    else if (/adb/i.test(err)) { code = FAILURE_CODES.ADB; reason = 'adb 报错'; from = 'err'; }
    else if (/没有点成|点了但/i.test(err)) { code = FAILURE_CODES.ASSERT_FAILED; reason = '点了但没生效'; from = 'err'; }
    else if (err) { code = FAILURE_CODES.UNKNOWN; reason = '未归类'; from = 'err'; }
  }

  // 多段尝试都失败时，最后再用"段"的失败类型兜底，并把"全是 canvas/a11y 没节点"识别出来
  if (!code && tries.length > 0) {
    const allMiss = tries.every((t) => t && t.ok === false);
    if (allMiss && tries.some((t) => /无障碍|a11y|节点/i.test(String(t.err ?? '')))) {
      code = FAILURE_CODES.CANVAS; reason = '无障碍树没命中（画布类界面）'; from = 'tries';
    } else if (allMiss) {
      code = FAILURE_CODES.NOT_FOUND; reason = '多段尝试都没命中'; from = 'tries';
    }
  }

  if (!code) {
    code = FAILURE_CODES.UNKNOWN;
    reason = reason || '没有错误信息';
  }
  const retryable = RETRYABLE.has(code);
  return {
    code,
    retryable,
    reason,
    suggestion: SUGGESTION[code] ?? SUGGESTION[FAILURE_CODES.UNKNOWN],
    from,
  };
}

/** 一行给模型看的失败摘要：`｜失败类型：not-found｜可重试：是｜建议：…`。 */
export function failureLine(cls) {
  if (!cls) return '';
  return `\n｜失败类型：${cls.code}（${cls.reason}）｜可重试：${cls.retryable ? '是' : '否'}｜建议：${cls.suggestion}`;
}

/**
 * 带判定的重试。**只对 retryable 的失败重试**，不可重试的直接返回，不浪费一次动作。
 *
 * @param {(attempt:number)=>Promise<any>} fn 返回值需含 `{ok, err?, code?}`；抛异常也会被分类
 * @param {{attempts?:number, delayMs?:number, key?:string}} [opts]
 */
export async function withRetry(fn, opts = {}) {
  const attempts = Math.max(1, Math.min(5, Number(opts.attempts ?? 2)));
  const delayMs = Math.max(0, Number(opts.delayMs ?? 200));
  const made = [];
  for (let i = 0; i < attempts; i += 1) {
    let r;
    try {
      r = await fn(i + 1);
    } catch (e) {
      r = { ok: false, err: String(e?.message ?? e) };
    }
    // 调用方可能已经自己分类过（`{ok:false, classify:{code}}` 或 `{failure:{code}}`）：
    // 直接沿用它的 code，别用缺失的 err 猜成 unknown（2026-12-02 单测抓到的第 14 处）。
    const preset = r?.classify?.code ?? r?.failure?.code ?? null;
    const cls = classifyFailure({ err: r?.err, code: preset ?? r?.code, stage: r?.stage, verdict: r?.verdict, tries: r?.tries });
    made.push({ attempt: i + 1, ok: Boolean(r?.ok), cls });
    if (r?.ok) return { ok: true, result: r, attempts: made };
    if (!cls.retryable) return { ok: false, result: r, cls, attempts: made, gaveUp: 'not-retryable' };
    if (i < attempts - 1) await new Promise((done) => setTimeout(done, delayMs));
  }
  const last = made[made.length - 1];
  return { ok: false, result: null, cls: last?.cls, attempts: made, gaveUp: 'attempts' };
}