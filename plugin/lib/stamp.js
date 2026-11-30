/**
 * 加载戳：证明"宿主到底有没有加载这个插件、apply 有没有跑"。
 *
 * 为什么需要它：插件文件、junction、profile 三处都挂好了，但宿主重启后工具依旧没进工具表，
 * 光看"工具列表里没有 phone_*"无法区分"插件没被加载"与"apply 抛错"。所以导入时和
 * apply 里各写一行到临时文件，重启后看这个文件就知道卡在哪一步。
 *
 * 位置：%TEMP%\dsh-phone-load.log（可用 DSH_PHONE_LOADSTAMP 覆盖）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STAMP_FILE =
  process.env.DSH_PHONE_LOADSTAMP || path.join(os.tmpdir(), 'dsh-phone-load.log');

/** 追加一行加载记录；任何异常都吞掉（不能因为记日志把插件拖挂）。 */
export function stamp(stage, extra = '') {
  try {
    const line = `${new Date().toISOString()} pid=${process.pid} stage=${stage}${extra ? ' ' + extra : ''}\n`;
    fs.appendFileSync(STAMP_FILE, line, 'utf8');
  } catch {
    /* ignore */
  }
}