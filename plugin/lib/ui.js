/**
 * ui.js — 无障碍树（uiautomator dump）解析与节点定位。
 *
 * 两条来自实测的铁律：
 *   1. **点 TextView 的文字 bounds 没用**，要上溯到 `clickable="true"` 的祖先再点它的中心。
 *   2. uiautomator 的 XML 是**扁平 <node> 序列**，层级只能靠开闭标签推出来；找祖先用
 *      「包含目标点、面积最小的可点击节点」比推层级更稳（同一层出现多个候选也不会错）。
 */

const BOUNDS_RE = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/;
const ATTR_RE = /([\w-]+)="([^"]*)"/g;

function unescapeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 解析 uiautomator dump 的 XML。
 * @param {string} xml
 * @returns {Array<object>} 节点数组（含 x1/y1/x2/y2/cx/cy/depth）
 */
export function parseUi(xml) {
  const nodes = [];
  let depth = 0;
  const tokenRe = /<node\b([^>]*?)(\/?)>|<\/node>/g;
  let m;
  while ((m = tokenRe.exec(xml)) !== null) {
    if (m[0] === '</node>') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const attrs = {};
    ATTR_RE.lastIndex = 0;
    let a;
    while ((a = ATTR_RE.exec(m[1])) !== null) attrs[a[1]] = unescapeXml(a[2]);
    const b = BOUNDS_RE.exec(attrs.bounds ?? '');
    const node = {
      index: nodes.length,
      depth,
      cls: attrs.class ?? '',
      desc: attrs['content-desc'] ?? '',
      text: attrs.text ?? '',
      id: attrs['resource-id'] ?? '',
      pkg: attrs.package ?? '',
      clickable: attrs.clickable === 'true',
      enabled: attrs.enabled !== 'false',
      scrollable: attrs.scrollable === 'true',
      focusable: attrs.focusable === 'true',
      password: attrs.password === 'true',
      x1: b ? Number(b[1]) : 0,
      y1: b ? Number(b[2]) : 0,
      x2: b ? Number(b[3]) : 0,
      y2: b ? Number(b[4]) : 0,
    };
    node.cx = Math.round((node.x1 + node.x2) / 2);
    node.cy = Math.round((node.y1 + node.y2) / 2);
    node.w = Math.max(0, node.x2 - node.x1);
    node.h = Math.max(0, node.y2 - node.y1);
    node.area = node.w * node.h;
    nodes.push(node);
    if (m[2] !== '/') depth += 1;
  }
  return nodes;
}

function contains(box, x, y) {
  return x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2;
}

/**
 * 找包含该点的**最小**可点击节点（即真正的点击目标）。
 * @param {Array<object>} nodes
 * @param {number} x
 * @param {number} y
 * @returns {object|null}
 */
export function clickableAncestorAt(nodes, x, y) {
  let best = null;
  for (const n of nodes) {
    if (!n.clickable || !n.enabled || n.area <= 0) continue;
    if (!contains(n, x, y)) continue;
    if (!best || n.area < best.area) best = n;
  }
  return best;
}

/**
 * 自上而下找：节点自身的可点击祖先链里，包含点、面积最小者。
 * @param {Array<object>} nodes
 * @param {object} node
 * @returns {object} 至少返回节点自己
 */
export function resolveClickTarget(nodes, node) {
  if (node.clickable && node.enabled) return node;
  return clickableAncestorAt(nodes, node.cx, node.cy) ?? node;
}

/**
 * 按条件筛选节点。
 * @param {Array<object>} nodes
 * @param {{text?: string, desc?: string, id?: string, cls?: string, contains?: boolean, clickableOnly?: boolean, index?: number, enabledOnly?: boolean}} q
 * @returns {Array<object>}
 */
export function findNodes(nodes, q = {}) {
  const containsMode = q.contains !== false;
  const has = (v) => typeof v === 'string' && v.length > 0;
  const match = (value, want) => {
    if (!want) return true;
    if (containsMode) return String(value).includes(want);
    return String(value) === want;
  };
  let out = nodes.filter((n) => {
    if (has(q.text) && !match(n.text, q.text)) return false;
    if (has(q.desc) && !match(n.desc, q.desc)) return false;
    if (has(q.id) && !match(n.id, q.id)) return false;
    if (has(q.cls) && !match(n.cls, q.cls)) return false;
    if (q.clickableOnly && !n.clickable) return false;
    if (q.enabledOnly !== false && !n.enabled) return false;
    return true;
  });
  // 需要点击时优先挑可点击的、面积小的（更具体）
  if (q.clickableOnly) {
    out = out.slice().sort((a, b) => a.area - b.area);
  } else {
    out = out.slice().sort((a, b) => {
      const ca = a.clickable ? 0 : 1;
      const cb = b.clickable ? 0 : 1;
      if (ca !== cb) return ca - cb;
      return a.area - b.area;
    });
  }
  if (Number.isInteger(q.index) && q.index >= 0) {
    return out[q.index] ? [out[q.index]] : [];
  }
  return out;
}

/** 一行文本描述一个节点（给模型看）。 */
export function describeNode(n) {
  const bits = [`#${n.index}`];
  if (n.cls) bits.push(n.cls.replace(/^android\.widget\./, '').replace(/^android\./, ''));
  if (n.id) bits.push(`id=${n.id.split('/').pop()}`);
  if (n.text) bits.push(`text="${n.text.slice(0, 40)}"`);
  if (n.desc) bits.push(`desc="${n.desc.slice(0, 60)}"`);
  bits.push(`@(${n.cx},${n.cy})`);
  bits.push(`box=${n.w}x${n.h}`);
  if (n.clickable) bits.push('可点');
  if (n.scrollable) bits.push('可滚');
  return bits.join(' ');
}

/**
 * 把节点列表压成给模型的紧凑清单。
 * @param {Array<object>} nodes
 * @param {number} max
 * @returns {string}
 */
export function summarizeUi(nodes, max = 140) {
  const interesting = nodes.filter((n) => n.clickable || n.text || n.desc || n.scrollable);
  const shown = interesting.slice(0, max);
  const lines = shown.map(describeNode);
  if (interesting.length > shown.length) {
    lines.push(`…还有 ${interesting.length - shown.length} 个节点未列出（用参数过滤）`);
  }
  return lines.join('\n');
}