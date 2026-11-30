/**
 * policy.js — 拟人化的「开关 + 询问策略」。
 *
 * 用户定的规则（m03144 / m03146）：
 *   - 拟人化默认**关闭**，且只在用户明确同意后开启；
 *   - **本会话权限 = 完全权限（danger-full-access）时，每个新对话只询问一次**，之后不再问；
 *   - 其他权限（read-only / workspace-write）**每次调用都要询问**；
 *   - 插件无法判定当前权限时，一律退回「每次都问」。
 *
 * 会话状态只存在插件进程内存里（key = 会话 id）：新对话自动清零，插件重启也清零。
 * 用户"同意只在本次会话有效"，任务结束或被要求关闭即复位。
 */

/** @type {Map<string, {human: boolean|null, askedFull: boolean, askedCount: number, permission: string|null, source: string|null}>} */
const sessions = new Map();

/** 会话 id：优先执行上下文里的 agent.session.id，退回环境变量。 */
export function sessionKey(exec) {
  const fromExec = exec?.agent?.session?.id
    ?? exec?.session?.id
    ?? exec?.agent?.sessionId
    ?? exec?.sessionId;
  if (typeof fromExec === 'string' && fromExec.length > 0) return fromExec;
  const fromEnv = process.env.DSH_PHONE_SESSION_ID ?? process.env.DSH_SESSION_ID;
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : 'unknown-session';
}

/** 取（或建）该会话的状态。 */
export function stateOf(key) {
  let s = sessions.get(key);
  if (!s) {
    s = { human: null, askedFull: false, askedCount: 0, permission: null, source: null };
    sessions.set(key, s);
  }
  return s;
}

/** 把各种可能的权限写法归一成 preset id。 */
export function normalizePermission(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const s = value.toLowerCase();
  if (s.includes('danger') || s === 'full' || s.includes('full-access') || s.includes('full_access')) {
    return 'danger-full-access';
  }
  if (s.includes('workspace')) return 'workspace-write';
  if (s.includes('read')) return 'read-only';
  return s;
}

function safeGet(obj, keys) {
  for (const key of keys) {
    try {
      const v = obj?.[key];
      if (typeof v === 'string' && v.length > 0) return { value: v, key };
    } catch {
      /* 某些宿主字段是 getter，可能抛错 */
    }
  }
  return null;
}

/**
 * 探测当前会话权限。
 *
 * 已确认的事实：插件侧**没有**官方的"本会话权限"读取接口（只有
 * `permissionPresets.catalog().defaultPreset`，那是宿主默认值，不是本会话）。
 * 所以按优先级探测多处以尽力拿到真实值，拿不到就返回 level=null，
 * 由调用方退回"每次都问"。
 *
 * @param {object} ctx
 * @param {object} exec
 * @returns {{level: string|null, isFull: boolean, source: string}}
 */
export function detectPermission(ctx, exec) {
  // ⭐ 权威来源：host 的 permissionPresets 服务。实测（dsh-phone diag probePerm）：
  //   permissionPresets.permissionState(exec.agent.session)
  //     → {preset:'danger-full-access', sandbox:'danger-full-access', approval:'never', seeded:true}
  //   permissionPresets.current(exec.agent.session) → 'danger-full-access'
  // 注意必须传**session 对象**（exec.agent.session），传 session id 字符串会被当成 preset 名报
  // 'unknown preset "session-…"'；传 exec.agent 会报 'session.snapshotEvents is not a function'。
  try {
    const svc = safeCall(() => ctx?.get?.('permissionPresets'));
    const sess = exec?.agent?.session;
    if (svc && sess) {
      if (typeof svc.permissionState === 'function') {
        try {
          const st = svc.permissionState(sess);
          const level = normalizePermission(st?.preset ?? st?.sandbox ?? st);
          if (level) {
            return {
              level,
              isFull: level === 'danger-full-access',
              source: 'permissionPresets.permissionState',
              raw: { preset: st?.preset, sandbox: st?.sandbox, approval: st?.approval },
            };
          }
        } catch { /* 继续试下一条 */ }
      }
      if (typeof svc.current === 'function') {
        try {
          const level = normalizePermission(svc.current(sess));
          if (level) {
            return { level, isFull: level === 'danger-full-access', source: 'permissionPresets.current' };
          }
        } catch { /* 继续 */ }
      }
    }
  } catch { /* 服务不存在就退回环境变量/启发式 */ }

  const envCandidates = [
    process.env.DSH_PHONE_PERMISSION,
    process.env.DSH_PERMISSION,
    process.env.DSH_SESSION_PERMISSION,
    process.env.DSH_FILE_POLICY,
  ];
  for (const raw of envCandidates) {
    const level = normalizePermission(raw);
    if (level) return { level, isFull: level === 'danger-full-access', source: 'env' };
  }

  const sessionObjs = [
    ['exec.agent.session', exec?.agent?.session],
    ['exec.session', exec?.session],
    ['ctx.session', safeCall(() => ctx?.session)],
  ];
  for (const [source, obj] of sessionObjs) {
    if (!obj) continue;
    const hit = safeGet(obj, [
      'permission',
      'permissionPreset',
      'preset',
      'permissionLevel',
      'sandboxPermission',
      'filePolicy',
      'approvalPolicy',
    ]);
    if (hit) {
      const level = normalizePermission(hit.value);
      if (level) return { level, isFull: level === 'danger-full-access', source: `${source}.${hit.key}` };
    }
  }

  // 宿主服务：只有 catalog()/current() 值得一试
  try {
    const svc = ctx?.get?.('permissionPresets');
    if (svc) {
      const current = typeof svc.current === 'function' ? svc.current() : undefined;
      const fromCurrent = current?.preset ?? current?.id ?? current;
      const levelCurrent = normalizePermission(typeof fromCurrent === 'string' ? fromCurrent : null);
      if (levelCurrent) {
        return { level: levelCurrent, isFull: levelCurrent === 'danger-full-access', source: 'permissionPresets.current()' };
      }
    }
  } catch {
    /* 没有这个服务 */
  }

  return { level: null, isFull: false, source: 'unavailable' };
}

function safeCall(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * 决定这次调用要不要提示用户、提示什么。
 * @param {{human: boolean|null, askedFull: boolean, askedCount: number}} state
 * @param {{level: string|null, isFull: boolean, source: string}} perm
 * @returns {{needAsk: boolean, text: string|null, human: boolean}}
 */
export function askDecision(state, perm) {
  const human = state.human === true;
  const decided = state.human !== null;
  if (decided) return { needAsk: false, text: null, human };

  const levelText = perm.level ?? '未知（按非完全权限处理）';
  if (perm.isFull) {
    if (state.askedFull) return { needAsk: false, text: null, human: false };
    state.askedFull = true;
    state.askedCount += 1;
    return {
      needAsk: true,
      human: false,
      text: `❓ 拟人化操作默认关闭。本会话权限为「${levelText}」，因此只问这一次：需要我开启拟人化吗？`
        + '（开启后本会话内不再询问；不开启就按最直接的机器操作执行。）',
    };
  }

  state.askedCount += 1;
  return {
    needAsk: true,
    human: false,
    text: `❓ 拟人化操作默认关闭。当前权限「${levelText}」（${perm.source}）不是完全权限，所以每次调用都会再问一次：`
      + '要不要开启拟人化？回复"开启"我就在本会话内保持开启。',
  };
}

/**
 * 供工具使用：拿会话状态 + 决策 + 生效的拟人化标志。
 * @param {object} ctx
 * @param {object} exec
 * @param {{humanize?: boolean}} defaults
 */
export function resolveMode(ctx, exec, defaults = {}) {
  const key = sessionKey(exec);
  const state = stateOf(key);
  const perm = detectPermission(ctx, exec);
  state.permission = perm.level;
  state.source = perm.source;
  const effective = state.human === null ? defaults.humanize === true : state.human;
  const decision = askDecision(state, perm);
  return { key, state, perm, effective, decision };
}

/** 设置/读取拟人化开关。 */
export function setHuman(key, value) {
  const state = stateOf(key);
  state.human = value;
  return state;
}

/** 给测试与诊断用：清空所有会话状态。 */
export function resetAll() {
  sessions.clear();
}