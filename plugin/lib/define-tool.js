/**
 * define-tool.js — 宿主 `defineTool()` 的离线兜底实现。
 *
 * 为什么需要：`@deepseek-ai/dsh-tools` 被打包进宿主的 `app.asar`，以 `link:`/junction
 * 安装的插件从自身路径向上解析不到这个包；`import()` 抛异常 → `apply()` 被 catch 吞掉
 * → **整个插件静默不注册任何工具**（dsh-see-now 的头部注释记录了这次真实故障）。
 *
 * 规则与宿主 `runSchemaCompiler` 一致：
 *   - 属性写 `required: true` 会提升到父级 `required` 数组并从属性里删掉；没写 = 可选。
 *   - `type: 'json'` 是 author-only 节点，编译成"只有注解、没有 type"的任意 JSON。
 *   - `properties` / `items` 递归，其余键原样透传。
 *
 * 不做：运行时参数校验（拿不到宿主的 validateJsonSchemaValue）。代价是模型传错参数时
 * 走各 handler 自己的默认值分支。
 */

const AUTHOR_ONLY_JSON = 'json';

function compilePropertyMap(map, path) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error(`${path} 必须是对象（属性名 → 值 schema）`);
  }
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(map)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`${path}.${key} 必须是值 schema 对象`);
    }
    const { required: mark, ...rest } = spec;
    if (mark !== undefined && mark !== true) throw new Error(`${path}.${key}.required 写了就只能是 true`);
    if (mark === true) required.push(key);
    properties[key] = compileValue(rest, `${path}.${key}`);
  }
  return required.length > 0 ? { properties, required } : { properties };
}

function compileValue(spec, path) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${path} 必须是值 schema 对象`);
  }
  const out = {};
  for (const [key, value] of Object.entries(spec)) {
    if (key === 'required') continue;
    if (key === 'properties') {
      const compiled = compilePropertyMap(value, `${path}.properties`);
      out.properties = compiled.properties;
      if (compiled.required) out.required = compiled.required;
      continue;
    }
    if (key === 'items') {
      out.items = compileValue(value, `${path}.items`);
      continue;
    }
    if (key === 'type' && value === AUTHOR_ONLY_JSON) continue;
    out[key] = value;
  }
  return out;
}

export function parametersToJsonSchema(spec) {
  const { properties, required } = compilePropertyMap(spec, 'parameters');
  return { type: 'object', properties, ...(required ? { required } : {}) };
}

/**
 * 输出 schema：同时接受两种写法。
 *
 * - **属性表**（本项目 16 个工具都用这种）：`{ ok: { type: 'boolean', ... }, text: ..., data: ... }`
 *   → 包成 `{ type: 'object', properties, required? }`
 * - **完整值 schema**：顶层带 `type`/`oneOf` 时按值 schema 编译，原样返回。
 *
 * 为什么必须包 `type:'object'`：宿主的 `ctx.tools.register()` 会调
 * `assertSupportedJsonSchema(output.schema)`，它只认
 * `type/oneOf/properties/required/additionalProperties/items/enum/const` + 注解；
 * 不包的话 `ok/text/data` 会被当成非法关键字抛 TypeError，
 * 16 个工具在 `apply()` 里全部静默失败（实测 `registered 0/16`）。
 */
export function outputSchemaToJsonSchema(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('schema 必须是对象');
  }
  if (Object.hasOwn(spec, 'type') || Object.hasOwn(spec, 'oneOf')) {
    return compileValue(spec, 'schema');
  }
  return parametersToJsonSchema(spec);
}

const IMAGE_KEY = 'imageAttachment';

/**
 * 把任意 execute 返回值压成"无损 JSON"——宿主会用这个条件校验工具输出，
 * 任何 `undefined` / `Date` / `Buffer` / 类实例 / NaN|Infinity 都会让整次调用报
 * `tool "x" returned invalid output: value is not lossless JSON`（实测踩过：
 * phone_deeplink 的返回值里带了一个 `err: undefined`，整个工具就被拒了）。
 *
 * 规则：
 *   - `undefined` / 函数 / symbol：对象里丢键，数组里变 null
 *   - 数字：只保留有限数，NaN/Infinity → null
 *   - Date → ISO 字符串；Buffer → base64 字符串；Map/Set → 数组
 *   - 非纯对象（类实例）→ 只取自有可枚举属性
 *   - 循环引用 → '[circular]'
 *   - `imageAttachment` 原样保留（render 要用它出图，不能改写）
 */
export function toLosslessJson(value, key, seen) {
  if (key === IMAGE_KEY) return value;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : null;
  if (t === 'bigint') return String(value);
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return value.toString('base64');
  const stack = seen ?? new Set();
  if (stack.has(value)) return '[circular]';
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const v = toLosslessJson(item, undefined, stack);
        return v === undefined ? null : v;
      });
    }
    if (value instanceof Map) return toLosslessJson([...value.entries()], undefined, stack);
    if (value instanceof Set) return toLosslessJson([...value], undefined, stack);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === IMAGE_KEY) { out[k] = v; continue; }
      const converted = toLosslessJson(v, k, stack);
      if (converted !== undefined) out[k] = converted;
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

/**
 * 与宿主签名一致的 defineTool 兜底。
 * @param {object} options
 * @returns {object} registry-ready definition
 */
export function defineToolCompat(options) {
  if (!options || typeof options !== 'object') throw new Error('defineTool: options 必须是对象');
  const { name, description, parameters, output, execute } = options;
  if (typeof name !== 'string' || !name) throw new Error('defineTool: name 必须是非空字符串');
  if (!output || typeof output !== 'object') throw new Error(`defineTool(${name}): 缺 output`);
  if (typeof output.render !== 'function') throw new Error(`defineTool(${name}): output.render 必须是函数`);
  if (typeof execute !== 'function') throw new Error(`defineTool(${name}): execute 必须是函数`);
  if (options.timeoutMs !== undefined
    && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${name}): timeoutMs 必须是正数`);
  }

  const tool = {
    name,
    description,
    parameters: parametersToJsonSchema(parameters ?? {}),
    output: {
      schema: outputSchemaToJsonSchema(output.schema ?? {}),
      render: output.render,
      ...(typeof output.presentationMeta === 'function' ? { presentationMeta: output.presentationMeta } : {}),
    },
    ...(options.deferLoading === true ? { deferLoading: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, exec) {
      const raw = await execute(args ?? {}, exec);
      // 单点清洗：任何工具都不许把 undefined/Date/Buffer/类实例漏给宿主，
      // 否则宿主整次调用报 "value is not lossless JSON"（见 toLosslessJson 注释）。
      return toLosslessJson(raw);
    },
  };
  if (typeof options.isConcurrencySafe === 'function') tool.isConcurrencySafe = options.isConcurrencySafe;
  return tool;
}

/**
 * 优先宿主实现，拿不到就退回本地等价物。
 * @returns {Promise<Function>}
 */
export async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (typeof mod?.defineTool === 'function') return mod.defineTool;
  } catch {
    /* 打包在 app.asar 里，解析不到属正常 */
  }
  return defineToolCompat;
}