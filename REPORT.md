# dsh-phone-control 阶段成果报告

> 日期：2026-12-01 · 设备：Redmi K40（alioth / Android 12 / 1080×2400）+ Redmi K80（按需）
> 作者：DSH 会话（模型：DeepSeek · 工具链：DSH + adb）

---

## 1. 这是什么

一套用 DSH 插件 + adb 操控**本机 USB 连接的安卓手机**的能力，目标是让模型能像人一样操作手机：

- 看：截图（可 OCR / 裁剪 / 缩放）、无障碍树 dump、帧尺寸与画面是否在动；
- 点：按坐标或按文字/描述/resource-id 命中控件（上溯 `clickable` 祖先）；
- 管：锁屏守卫、息屏托管（屏幕不发光仍可操作）、拟人化（默认关）、多设备切换。

`dsh-phone` 插件 + `phone-control` 技能，两者已在本机长期使用，本文是当前成果的汇总与备份说明。

---

## 2. 交付物清单

| 类型 | 位置 | 规模 |
|---|---|---|
| 插件代码 | `plugin/lib/`（12 个模块） | `device.js` 62KB、`tools.js` 62KB、`ocr.js` 15KB、`adb.js` 10.6KB 等 |
| 插件工具 | `plugin/lib/tools.js` | **19 个工具** |
| 自测 | `plugin/test/`（14 个 `.mjs`） | 断言 200+，全绿 |
| 技能 | `skills/phone-control/SKILL.md` | 12.5KB |
| 文档 | `plugin/README.md`、`docs/ba-plugin-test.md` | 22KB + 7KB |
| 平台 | Windows 11 + DSH 宿主 | Node ≥ 20，无第三方依赖（除 adb/ffmpeg 外部条件） |

### 2.1 工具一览（19）

| 工具 | 做什么 |
|---|---|
| `phone_devices` | 列出设备（序列号/型号/Android 版本） |
| `phone_state` | 前台 Activity、亮屏/锁屏、电量、尺寸/density、四空间像素换算、可选画面运动检测 |
| `phone_shot` | 截图；可选 `ocr`（返回文字+bbox）、`crop`、`scale`（省 token） |
| `phone_ui` | 无障碍树可点/有文字节点列表，可按 text/desc/id 过滤 |
| `phone_tap` | 按坐标/文字/描述/id 点击；支持 `space`（帧/物理）、`verify`、`expectText`、`expectGone` |
| `phone_tap_text` | 按可见文字点控件（自动上溯可点祖先） |
| `phone_swipe` | 滑动（拟人化时 3–5 段曲线轨迹） |
| `phone_key` | home/back/enter/tab/del/recent/power/睡眠/音量等 |
| `phone_type` | 输入英文数字（中文由 MIUI 输入法吞字母，工具会直接拒绝并给替代） |
| `phone_shell` | 设备上跑 shell；超时/上限 300s，输出截断有标记，超时也返回已捕获输出 |
| `phone_deeplink` | `am start -a VIEW -d <uri>`，中文搜索/直达页面靠它 |
| `phone_open_app` | 启动应用（先 resolve-activity 再 `am start -n`，避免被商店劫持） |
| `phone_wait` | 等前台 Activity / 文字 / 描述出现 |
| `phone_wait_idle` | 等画面静止（帧差分，动画页会超时并明确报 idle=false） |
| `phone_find` | OCR 找字并定位；`pick:"button"` 认弹窗按钮（不靠估坐标）；`tap`/`expectGone` 一步到位 |
| `phone_record` | `screenrecord` 录屏 3–180s（返回本机 mp4 路径、ffprobe 时长/帧数） |
| `phone_headless` | 息屏托管：亮度 0 + 保持唤醒（截图/点击照常），`off` 原样还原 |
| `phone_mode` | 拟人化开关与状态查询（默认关；仅本会话） |
| `phone_diag` | 自检：adb 路径/版本、设备、宿主服务/权限、临时文件清理 |

### 2.2 技能

`skills/phone-control/SKILL.md` 记录了：坐标口径（帧 = 明确尺寸，含旋转）、`dump` 坐标 vs 输入坐标、点 TextView 要上溯祖先、中文输入限制、锁屏/息屏约定、多设备、验证与等待的用法、以及"弹窗按钮用找的不是猜的""断言失败 vs 读不到"两节新约定。

---

## 3. 本阶段重点修复（三条）

### 3.1 弹窗按钮：从「猜坐标」改成「找出来」

**问题**：扫荡的确认按钮真实位置 (1412,762)、完成面板 (1190,916)，早期用"面板中心 + 偏移"点空过两次。

**修法**：
- OCR 全屏 → 行级归一化（全角→半角、`〇→0`、`／→/`） → 筛"短词按钮"（`確認/開始/領取/取消/關閉…`，1–2 字泛用词只认精确相等，避免"這是說明文字"被当成"是"）；
- 排序：确认类 > 取消类 → 精确优先 → 越靠近屏幕中心/右下；
- OCR 读不出按钮时**退回无障碍树**（Button 节点 → 再走同一套筛选），结果标注 `buttonSource: ocr | a11y`。

**证据**（Redmi K40，设置 App）：
- 「強制停止」确认弹窗：OCR 11 行、按钮 5 个都粗体斜体、只有 1 个能被短词表认出；`pick:button` 选中 `取消`，坐标 (299,2250)，无障碍树真值 (300,2228)——**差 22px，命中**。
- 二维码弹窗：OCR 完全读不到「完成」，a11y 兜底给出 `(540,2228)`，与 a11y 真值**逐像素一致**。

### 3.2 断言：从「画面变了」改成「预期出现/消失」

**问题**：弹窗吞掉点击时 `changed` 仍为 true，旧版报"成功"，实际没生效。

**修法**：
- `phone_tap` 新增 `expectText` / `expectGone`，带断言时最多 4 次小步平移重试（0 / +16 / −16 / +14px）；
- 返回 `verdict` 四态：`asserted`（断言命中）/ `clicked`（点了但只知画面变了）/ `changed-only` / `assert-failed`；
- 断言阶段化：`stage: capture | ocr | ok`——截图或 OCR 不可用时返回 `capture-blocked`，**明确说"无法判定"而不是诬告"动作没生效"**。

**证据**：
- 设置页返回场景，截图瞬时失败（0 字节），旧版报"动作失败"，新版报 `capture-blocked` 并提示原因。
- `phone_tap expectText=裝置名稱` 在蓝牙页一次命中；反向测试"肯定不會出現的字"给出明确 `assert-failed`。

### 3.3 小字 OCR：归一化 + 进度对解析

**问题**：Unity 小字（次數 5/10）与全角符号常读错。

**修法**：`normalizeOcrText`（全角→半角、同形字、`／→/`）+ `canon` 统一匹配 + `parseProgress("次數 5 ／ 10") → {num:5, den:10}`；行高 < 22px 时按 2x 重 OCR 单行。

**证据**：`次數` 行解析出 5/10；OCR 数字与画面一致。

---

## 4. 实测记录（节选）

**普通 App（设置）**
- `phone_ui` 主页 98 节点、蓝牙子页 96 节点、应用信息 57 节点，节点带真实文字与 `clickable` 标记 → 定位稳定，`phone_tap_text 藍牙` 一次命中。
- 无障碍树坐标就是输入坐标（rotation 0 实测一致）。

**游戏（蔚蓝档案，Unity）**
- `phone_ui` 只 5 个节点（画布无无障碍），全部靠截图 + OCR + 帧坐标。
- 横屏帧 2400×1080，帧坐标点击命中（`hitVerified: true`）；`wait_idle` 在战斗演出中永不静止（设计如此，会明确超时）。
- 加速器/网络异常时游戏会弹「網路存取不順暢」→ 恢复后重进即可（不是维护）。

**耗时基线（K40）**
| 动作 | 耗时 |
|---|---|
| 截图 1080×2400 | 0.46–1.9s（文件 3.0MB） |
| OCR 全屏 | 0.71–0.84s |
| `uiautomator dump` | 热 3s / 冷 9.4s |
| `phone_find pick=button` 全流程 | 3.7–5.3s（OCR + dump） |
| 录屏 3s 720p | 设备文件 16.6KB，pull 24ms |

**图像 token 口径**（与宿主 patch 网格一致，参考 `dsh-see-now` 的 `tokens.js`）
- 公式：`tokens = rows × (cols + 1) + 2`，每格 42×42px，单图上限 1024。
- 1080×2400 全屏 ≈ 1568 → 被压到 ~1024；`scale:0.5`（540×1200）≈ 408。

---

## 5. 已知限制（诚实清单）

1. **横屏（rotation 1/3）不做 a11y 兜底**：无障碍树 bounds 是自然坐标系，与横屏帧不同轴，暂时只走 OCR。
2. **FLAG_SECURE 页面**（二维码/密码/银行/DRM）截图 0 字节，OCR 与断言不可用；只能退回 `phone_ui` / `phone_tap_text`。
3. **游戏内文字依赖字号**：小字、艺术字、深色底浅色字会漏读；OCR 不是万能的。
4. **`phone_ui` 3 秒**（uiautomator dump）是当前最大耗时项。
5. **中文输入**：MIUI 输入法吞字母，`phone_type` 拒绝中文，需用 `phone_deeplink` 或剪贴板方案（未做）。
6. **多设备并发**未实现（工具都是串行单设备）。
7. 系统级横屏 `wm/settings` 改不出来（K40），只能靠 App 自身全屏。

---

## 6. 下一步（**待批准，尚未动手**）

按收益排序，供选择：

| 项 | 做法 | 预期收益 |
|---|---|---|
| A 多帧拼一张图 | `sheet.js` 2×2/2×3 排版 + `phone_shots` 工具 | 3 张图 1224 → 233 token |
| B 区域裁剪 | `phone_shot region:"dialog"/"bottom"/"top"` | OCR 更准、token 更少 |
| C 稳定后再截图 | 点完等画面静止（≤300ms）再截 | 每动作省 0.3–0.8s，少误判 |
| D 断言延迟重试 | 失败后延时 20% 再断言 | 通过率小幅提升 |
| E a11y 缓存 | 3s → 0.8s，窗口/焦点变化作废 | 收益最大、需先验证 |

---

## 7. 安装与升级

1. 把 `plugin/` 复制到 `D:\deepseek\project\dsh-phone`（或任意目录）。
2. profile 的 `package.json` 加 `"dsh-phone": "link:<该目录>"`（已装则用 junction：`New-Item -ItemType Junction -Path <profile>\node_modules\dsh-phone -Target <该目录>`）。
3. `cordis.patch.yml` 的 `insert` 追加 `{id: dsh-phone, name: '@deepseek-ai/dsh-phone', config: {...}}`（保留已存在条目，勿重复 insert）。
4. 热重载：改 profile 的 `cordis.patch.yml` 并保持 6–7 秒再还原 → 同进程重载，加载戳 `registered 19/19` 写入 `%TEMP%\dsh-phone-load.log`。
5. 技能放 `C:\Users\<你>\.dsh\skills\phone-control\SKILL.md`（热生效）。

---

## 8. 一句话总结

**这套东西的价值不在"能点"，而在"点错时能说清楚为什么"**：按钮靠找不靠猜、断言能区分"没生效"和"读不到"、每个动作带证据（坐标/命中框/耗时/verdict），并且限制写明白而不是掩盖。