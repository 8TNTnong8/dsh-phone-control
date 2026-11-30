/**
 * dsh-phone — 手机操控工具集（只走 adb）。
 *
 * 目标（m03146）：把过去所有手机操控经验固化成可复用工具：
 *   - 主设备固定 K40；K80 只在明确需要时接入；多台设备必须显式指定序列号，**永不猜**；
 *   - 内置可开关的「拟人化操作」，默认关闭；
 *   - 询问策略：本会话为完全权限时每个新对话只问一次，否则每次调用都问，权限判不出就一律每次问；
 *   - 只走 adb：不建窗口、不抢本机前台、不碰相册、不改用户设置、不 root、不留常驻进程。
 *
 * 结构：
 *   lib/adb.js        adb 发现与调用（spawn 传数组，绕开引号地狱）
 *   lib/device.js     设备原语（截图/裸帧差分/UI dump/点击/滑动/按键/输入/深链/状态）
 *   lib/ui.js         无障碍树解析、可点击祖先、节点过滤
 *   lib/human.js      拟人化：抖动延时、框内偏移、曲线滑动、分块输入
 *   lib/policy.js     权限探测 + 按会话的询问状态
 *   lib/tools.js      15 个工具的 schema 与实现
 *   lib/define-tool.js 宿主 defineTool 的离线兜底
 */

import { objectSchema } from './local-schema.js';
import { buildTools } from './tools.js';
import { stamp, STAMP_FILE } from './stamp.js';

stamp('module-imported');

/** 可选依赖：schemastery（被打包进 app.asar，link 安装时常拿不到）。 */
let z = null;
try {
  z = (await import('@deepseek-ai/schemastery')).default;
} catch {
  z = null;
}

export const name = 'dsh-phone';

/** 只强制要求 tools；attachments 等服务按可选处理（`ctx.get` 包 try）。 */
export const inject = ['tools'];

/** 配置字段：`{type, default}`，同时驱动 schemastery 与本地兜底校验。 */
const FIELDS = {
  enabled: { type: 'boolean', default: true },
  primarySerial: { type: 'string', default: '23cddc72' },
  adbPath: { type: 'string', default: '' },
  humanize: { type: 'boolean', default: false },
  headless: { type: 'string', default: 'dim' },
  headlessOnConnect: { type: 'boolean', default: true },
  maxUiNodes: { type: 'number', default: 140 },
  tapJitterPx: { type: 'number', default: 6 },
};

const DEFAULTS = Object.freeze(
  Object.fromEntries(Object.entries(FIELDS).map(([key, spec]) => [key, spec.default])),
);

function schemasteryShape() {
  return Object.fromEntries(
    Object.entries(FIELDS).map(([key, spec]) => [key, z[spec.type]().default(spec.default)]),
  );
}

export const Config = z === null ? objectSchema(FIELDS) : z.object(schemasteryShape());

function readSettings(config) {
  const settings = { ...DEFAULTS };
  if (config !== null && typeof config === 'object') {
    for (const [key, value] of Object.entries(config)) {
      if (key in DEFAULTS && value !== undefined) settings[key] = value;
    }
  }
  return settings;
}

/**
 * 插件入口。
 * @param {object} ctx cordis 上下文
 * @param {object} [config]
 */
export function apply(ctx, config) {
  const settings = readSettings(config);
  stamp('apply-enter', `enabled=${settings.enabled} configIn=${config === undefined ? 'undefined' : JSON.stringify(config)}`);
  if (settings.enabled === false) return;

  const log = (msg) => {
    try {
      ctx?.logger?.info?.(`[dsh-phone] ${msg}`);
    } catch {
      /* 没有 logger 就算了 */
    }
  };

  let tools;
  try {
    tools = buildTools(ctx, settings);
  } catch (e) {
    // 定义阶段出错就等于插件不可用：留痕而不是静默
    stamp('buildTools-threw', String(e?.message ?? e));
    try {
      ctx?.logger?.error?.(`[dsh-phone] buildTools 失败: ${e?.stack ?? e}`);
    } catch {
      /* ignore */
    }
    return;
  }

  const disposers = [];
  for (const tool of tools) {
    try {
      const dispose = ctx.tools.register(tool);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (e) {
      log(`注册 ${tool.name} 失败: ${e?.message ?? e}`);
    }
  }
  log(`已注册 ${disposers.length}/${tools.length} 个工具（主设备 ${settings.primarySerial}，拟人化默认 ${settings.humanize ? '开' : '关'}，息屏托管 ${settings.headlessOnConnect === false ? '关' : settings.headless}）`);
  stamp('registered', `${disposers.length}/${tools.length} stampFile=${STAMP_FILE}`);

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      // 先把托管过的设备还原回原来的显示/电源设置，再注销工具：
      // 否则插件一停，手机就永远停在亮度 0 的黑屏状态。
      try {
        const restore = tools?.restoreAll;
        if (typeof restore === 'function') {
          Promise.resolve(restore()).then((done) => {
            for (const d of done ?? []) log(`收尾还原 ${d.serial}: ${d.ok ? 'OK' : '失败'}`);
          }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    }, 'dsh-phone: tools');
  }
}