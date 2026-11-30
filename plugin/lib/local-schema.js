/**
 * local-schema.js — 配置 schema 的离线兜底（StandardSchemaV1）。
 *
 * 为什么需要：`@deepseek-ai/schemastery` 被打包进宿主的 app.asar，以 `link:`/junction
 * 安装的插件从自身路径向上解析不到它。cordis 在加载插件时会调用
 * `Config['~standard'].validate(config)`，拿不到 schemastery 时就退到这里。
 *
 * 字段表形态：`{ 字段名: { type: 'boolean'|'string'|'number', default: any } }`。
 */

/**
 * @param {Record<string, {type: string, default: any}>} fields
 * @returns {{'~standard': {version: number, vendor: string, validate: Function}}}
 */
export function objectSchema(fields) {
  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-phone',
      /**
       * 只做宽松校验：缺省补默认值、类型不符报 issue。
       * @param {unknown} value
       * @returns {{value: Record<string, unknown>} | {issues: Array<{message: string, path: string[]}>}}
       */
      validate(value) {
        const src = value !== null && typeof value === 'object' ? value : {};
        const out = {};
        const issues = [];
        for (const [key, spec] of Object.entries(fields)) {
          const raw = src[key];
          if (raw === undefined || raw === null) {
            out[key] = spec.default;
            continue;
          }
          if (typeof raw !== spec.type) {
            issues.push({ message: `${key} 必须是 ${spec.type}`, path: [key] });
            out[key] = spec.default;
            continue;
          }
          out[key] = raw;
        }
        if (issues.length > 0) return { issues };
        return { value: out };
      },
    },
  };
}