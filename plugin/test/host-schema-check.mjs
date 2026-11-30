/**
 * 对照宿主 `register()` 的校验，检查插件产出的 16 个工具定义。
 *
 * 宿主的检查（从 app.asar 里 dsh-tools/lib/index.js 读到）：
 *   1) output 必须是对象、`output.render` 必须是函数；
 *   2) assertSupportedJsonSchema(output.schema)：只允许
 *      type/oneOf/properties/required/additionalProperties/items/enum/const
 *      + 注解 description/title/default/examples；type 与 oneOf 不能同时出现；
 *      oneOf 必须是 ≥2 个 schema 的数组；没有 type 也没有 oneOf 时不能带
 *      properties/required/additionalProperties/items/enum/const。
 *   3) timeoutMs 若给了必须是正有限数；名字不能是 run_code。
 */
import { buildTools } from 'file:///D:/deepseek/project/dsh-phone/lib/tools.js';

const CONSTRAINT = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const ANNOTATION = new Set(['description', 'title', 'default', 'examples']);
const ONE_OF_SIBLINGS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const'];
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function check(node, path, out) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    out.push(`${path} must be a schema object`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (CONSTRAINT.has(key) || ANNOTATION.has(key)) continue;
    out.push(`${path}.${key} is not a supported keyword`);
  }
  if ('description' in node && typeof node.description !== 'string') out.push(`${path}.description must be a string`);
  if ('title' in node && typeof node.title !== 'string') out.push(`${path}.title must be a string`);
  const hasType = Object.hasOwn(node, 'type');
  const hasOneOf = Object.hasOwn(node, 'oneOf');
  if (hasType && hasOneOf) { out.push(`${path} cannot declare both type and oneOf`); return; }
  if (!hasType && !hasOneOf) {
    for (const k of ONE_OF_SIBLINGS) if (k in node) out.push(`${path}.${k} requires type or oneOf`);
    return;
  }
  if (hasOneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) out.push(`${path}.oneOf must have >=2 schemas`);
    else node.oneOf.forEach((s, i) => check(s, `${path}.oneOf[${i}]`, out));
    return;
  }
  const type = node.type;
  if (!TYPES.has(type)) out.push(`${path}.type "${type}" unsupported`);
  if (type === 'object') {
    if ('properties' in node) {
      if (node.properties === null || typeof node.properties !== 'object' || Array.isArray(node.properties)) out.push(`${path}.properties must be an object`);
      else for (const [k, v] of Object.entries(node.properties)) check(v, `${path}.properties.${k}`, out);
    }
    if ('required' in node) {
      if (!Array.isArray(node.required) || node.required.some((x) => typeof x !== 'string')) out.push(`${path}.required must be string[]`);
      else if (node.properties) for (const r of node.required) if (!Object.hasOwn(node.properties, r)) out.push(`${path}.required "${r}" not in properties`);
    }
    if ('additionalProperties' in node && typeof node.additionalProperties !== 'boolean') check(node.additionalProperties, `${path}.additionalProperties`, out);
  } else if (type === 'array') {
    if (!('items' in node)) out.push(`${path}.items is required for type array`);
    else check(node.items, `${path}.items`, out);
  } else {
    for (const k of ['properties', 'required', 'items', 'additionalProperties']) if (k in node) out.push(`${path}.${k} requires matching type`);
  }
}

const settings = {
  enabled: true, primarySerial: '23cddc72', adbPath: '', humanize: false,
  headless: 'dim', headlessOnConnect: false, maxUiNodes: 140, tapJitterPx: 6,
};
const tools = buildTools({ logger: console, get: () => undefined }, settings);
console.log('工具数 =', tools.length);
let bad = 0;
for (const t of tools) {
  const v = [];
  if (!t.output || typeof t.output !== 'object') v.push('output missing');
  else {
    if (typeof t.output.render !== 'function') v.push('output.render must be a function');
    if (t.output.schema === undefined) v.push('output.schema missing');
    else check(t.output.schema, 'output.schema', v);
  }
  if (t.timeoutMs !== undefined && !(Number.isFinite(t.timeoutMs) && t.timeoutMs > 0)) v.push('timeoutMs invalid');
  if (t.name === 'run_code') v.push('name reserved');
  if (v.length) { bad += 1; console.log(`\n✗ ${t.name}`); v.forEach((x) => console.log('   ', x)); }
}
console.log(`\n${bad === 0 ? '全部通过宿主的 schema 校验' : `${bad} 个工具会被宿主拒绝`}`);
console.log('\n--- 样例：phone_shot 的 output.schema ---');
console.log(JSON.stringify(tools.find((t) => t.name === 'phone_shot').output.schema));
console.log('\n--- 样例：phone_tap 的 parameters ---');
console.log(JSON.stringify(tools.find((t) => t.name === 'phone_tap').parameters, null, 1));