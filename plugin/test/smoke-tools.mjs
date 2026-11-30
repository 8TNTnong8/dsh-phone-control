/**
 * smoke-tools.mjs — 用真实定义 + 假 ctx 跑一遍新工具（不经宿主，验证文本/行为）
 * 跑法：node test/smoke-tools.mjs
 */
import { buildTools } from '../lib/tools.js';
import { findAdbAsync } from '../lib/adb.js';

const adb = await findAdbAsync();
const logs = [];
const ctx = {
  logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) },
  get: () => undefined,
  effect: () => () => {},
  tools: { register: () => () => {} },
};
const settings = { enabled: true, primarySerial: '23cddc72', adbPath: '', humanize: false, headless: 'dim', headlessOnConnect: true, maxUiNodes: 140, tapJitterPx: 6 };
const tools = buildTools(ctx, settings);
// buildTools 返回的是**数组**（额外挂了 restoreAll/provisioned），不是按名字索引的对象
const by = new Map(tools.map((t) => [t.name, t]));

const exec = { agent: { session: { id: 'smoke-session' } } };
function show(title, r) {
  console.log(`\n───── ${title} ─────`);
  console.log(String(r?.text ?? '').slice(0, 700));
  console.log('data keys:', Object.keys(r?.data ?? {}).join(','));
}

const state = await by.get('phone_state').execute({}, exec);
show('phone_state', state);

const shot = await by.get('phone_shot').execute({ ocr: true, scale: 0.5 }, exec);
show('phone_shot {ocr:true, scale:0.5}', shot);

// 拿 OCR 的第一条文本来找它自己（证明 find 链路可用）
const lines = shot?.data?.ocr?.lines ?? [];
const cand = lines.map((l) => String(l.text ?? '').replace(/\s+/g, '')).find((t) => t.length >= 2 && /[\u4e00-\u9fa5A-Za-z]/.test(t));
if (cand) {
  const found = await by.get('phone_find').execute({ text: cand.slice(0, 4), tap: false }, exec);
  show(`phone_find {text:"${cand.slice(0, 4)}"}`, found);
}

const idle = await by.get('phone_wait_idle').execute({ timeoutMs: 5000 }, exec);
show('phone_wait_idle', idle);

const tapBad = await by.get('phone_tap').execute({ x: 5000, y: 9000 }, exec);
show('phone_tap 越界', tapBad);

const tapPhy = await by.get('phone_tap').execute({ x: 100, y: 200, space: 'physical', verify: true }, exec);
show('phone_tap {space:physical, verify}', tapPhy);

const sh = await by.get('phone_shell').execute({ cmd: 'sleep 3; echo done-late', timeoutMs: 1200 }, exec);
show('phone_shell 超时', sh);
console.log('timedOut/truncated:', sh?.data?.timedOut, sh?.data?.truncated, 'exit=', sh?.data?.code);

const restore = await tools.restoreAll?.();
console.log('\n收尾 restoreAll:', JSON.stringify(restore));