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

**这套东西的价值不在"能点"，而在"点错时能说清楚为什么"**：按钮靠找不靠猜、断言能区分"没生效"和"读不到"、每个动作带证据（坐标/命中框/耗时/verdict），并且限制写明白而不是掩盖。---

## 9. 2026-12-01 追加：A/B/C/D/E 五项落地与实测（alpha）

按用户指定的顺序（A→B→D→验E→C）实施，全部真机验证，第 20 个工具 `phone_shots` 上线。

### A. 多帧拼一张图（`phone_shots` + `plugin/lib/sheet.js`）

- 1–4 张拼一张联系表；**2 张用 2×1 并排**（2×2 会空半张画布：798×1752=842 token vs 798×879=422），3–4 张 2×2、5–6 张 2×3、7–9 张 3×3。
- 每格保持原画面比例（横竖混拼不变形），顺序"左→右、上→下"，格 1 最早；每格给字节/耗时/与上一格的感知差。
- 实测（1080×2400 设置页 2 张）：`分开传≈2048 token（2×1024，按宿主单张 1024 上限）→ 拼版 422（省 79%）`，拼版耗时 262ms，拼版 317KB。
- token 口径与宿主一致：`tokens = rows×(cols+1)+2`，格 42px、patch 14px、3:1 降采样；不画文字编号（会糊），靠 text 说明"格 N"。

### B. 区域裁剪（`phone_shot.region`）

- 预设 `dialog`（中间 88%×56%）/`bottom`（底部 28%）/`top`/`center`，**按比例**（竖横屏通用），也吃显式 `{x,y,w,h}`；`crop` 优先于 `region`。
- 短边 <544 自动放大到 544（宿主对 <544×544 按该面积计费，放大不涨价）：`区域 dialog → [65,528 950x1344]，放大 1×`。
- 单测 `test/region-sheet.mjs` 15 项：竖屏 dialog = [65,528 950x1344]、横屏 bottom = [0,778 2400x302]、错误分支报可选名。

### D. 断言延时重试

- 弹窗常在点击后 100–200ms 才画出来：断言失败先等 **200ms** 复判（每落点 2 次），仍不动才 ±16px 平移重试（最多 4 个落点），报告写"前 N 次断言没过，偏移重试后才生效"。
- 截图/OCR 不可用（FLAG_SECURE、瞬时失败）时返回 `capture-blocked` 并**明确说"无法判定"**，不再诬告动作失败。

### E. 无障碍树复用（先验证，后落地）

- 先做可行性实验（`_scratch/a11y-cache-probe.mjs`）：同一静屏连续 5 次 `uiautomator dump` 的 XML **逐字节一致**（34116B，哈希唯一），单次 2470–2600ms；帧指纹抖动 0–0.05，真实变化 >5 → 阈值 1.5 安全。
- 落地：`uiDump({cache:true})` 命中前先付一次裸帧（0.73s）证明"画面没变"，`delta≤1.5` 才复用 20s 内的树；只有连读路径开（`tapByQuery`/`waitFor` 文本/`findText` 兜底），`phone_ui` 单次不开。
- 实测：miss **2559ms** → hit **729ms**（省 72%）；`phone_find` 连查两次 **8663ms → 4308ms**。

### C. 动作后等稳定再截图（`settle`）

- `settleScreen()`：连续两帧感知差 <2 且持续 120ms 才算稳定，最多等 1.6s，等不到**如实报"画面一直在动"**（Unity 动画永不静止，不能无限等）。
- `phone_shot/phone_shots/phone_tap/phone_find` 的 `settle:true`（默认关）；报告写 `稳定：已静止再断言（差 0，等了 1684ms）` 或 `稳定：⚠️ 画面一直在动（差 48.12）——这一轮断言失败不等于动作没生效`。
- 单测 `test/settle.mjs` 3 项：静止页 settled=true frames=2 delta=0 1684ms；`maxMs:200` 诚实报 settled=false；`expectTextOnScreen` 回传 settle。

### 验证汇总

| 项 | 结果 |
| --- | --- |
| 新单测 | `sheet 17/17`、`region-sheet 15/15`、`settle 3/3` |
| 回归 | `plugin-wiring 19`、`frame-logic 15`、`new-caps 18`、`record-expect 8`、`render-contract 11`、`lossless 9`、`text-robust 19`、`hsv-diff 10` 全过 |
| 弹窗端到端（真实 MIUI 弹窗） | `phone_find pick:"button" text:"確定" expectGone:"要結束執行嗎"` → 认出按钮中心 (761,2209)、点后校验有变化、断言弹窗已消失 ✓ |
| 热重载 | 每轮 `registered 20/20`（同进程，无需重启 DSH） |

### 非游戏 vs 游戏（回答"不在游戏里头表现如何"）

| 场景 | 元素定位 | 一次动作往返 | 可靠性 |
| --- | --- | --- | --- |
| 设置/系统 App（有 a11y 树，98 节点） | 真实控件 + 精确 bounds，`phone_tap_text` 一次命中 | 4.6s（含 2.5s dump）→ 复用后 ~2.1s | 最高：能按文字/描述/ id 精确定位，断言有真值校验 |
| 普通 App 弹窗 | a11y 有按钮节点时直接读；OCR 不到时 `pick:"button"` 自动退 a11y | 3.5–5.3s | 高：两种来源互备 |
| Unity/游戏画布（0–5 节点） | 只能 OCR + 固定坐标/视觉判据 | 3.1s 截图 + 0.8s OCR | 中：小字/美术字会误读；必须 `expectText/expectGone` 断言 |
| FLAG_SECURE 页（密码/二维码/银行） | 截图 0 字节，**OCR 与断言全不可用**，只能 a11y | 取决于 a11y | 受限（已在报告里明说，不假装能截） |

---

## 10. 速度与准确度：实测数字（2026-12-01）

一台 K40（1080×2400，USB，竖屏），同一次运行里的中位数：

### 原语成本（adb + 设备决定，插件压不下去）

| 动作 | 一次 |
| --- | --- |
| `uiautomator dump` | **2.5–3.0s**（冷/热都差不多；这是最大的单项成本） |
| 裸帧 `screencap`（笔指纹用） | 0.56–0.78s |
| 整屏截图（PNG，~2.9MB） | **1.60–1.70s** |
| OCR 一张 1080×2400 | **0.77–0.81s**（21 行） |
| `input tap`（不校验） | **0.32–0.38s**（首连 1.3s） |

### 路径成本（优化对象）

| 路径 | 一次 | 备注 |
| --- | --- | --- |
| `phone_find` 冷（截图+OCR，未命中时退 a11y 兜底） | **2.4s** | 只是"找字"时不 dump 就是 2.4s |
| `uiDump` 复用（画面没变） | **0.76s** | 比不复用省 1.8s（`reused=true, delta=0`） |
| `phone_find` 连查两次 | **8.7s → 4.3s** | 第二次命中缓存 |
| 整屏 `phone_shot` | 1.68s | |
| `region:"dialog"` 截图+裁 | 1.9s | 出 950×1344 / 1.2MB（省 token，耗时略增） |
| `phone_shots` 2 张（截图×2 + 拼版） | **3.6s** | 拼版 422 token vs 分开传 2048（省 79%） |

结论：**"找字"已经不再是瓶颈，dump 和截图是**。想更快只有一条路——少 dump、少整屏截图（用 region/拼版/缓存）。

### 准不准（10 个靶子，真值取无障碍树节点的矩形）

判据：点下去的位置**是否落在目标控件的矩形内**（不是"中心和控件中心差几像素"——居中标签的文字墨迹中心天然偏 100px+）。

| 结果 | 数量 | 说明 |
| --- | --- | --- |
| 落在目标控件内 | **7/10** | 其中 5 个中心距 97–387px（都是居中/靠左标签的墨迹偏移，点进去仍然命中同一控件） |
| 同名文字选错实例 | 2/10 | 「設定」被匹配到页面底部同名项；「0B」三处命中取到最下面那处 |
| OCR 没读出 | 1/10 | 小字号「0.0%」在 1080 宽下读不出（放大到 2× 才行） |

针对这三类各改了一处（都验证过）：

1. **不再用"所有命中的并集"定位**：改为"最像的那一行"（整行相等 > 长度相近 > 越靠上），并集放在 `boxUnion` 里只作排查。此前「月流量消耗 / 電量消耗」两个模糊命中会并成一个框，中心落在两行之间。
2. **整行相等优先于包含匹配**：找「設定」不再命中「啟動設定」「系統設定項目」——先筛整行相等的行，没有才退回包含。
3. **同名多处可收敛**：结果带 `ambiguous`/`candidates`，`phone_find` 新增 `index`（点第几处）与 `region`（只在某块区域里找）。实测：全屏找「0B」3 处 → 限定 `{x:480,y:940,w:560,h:90}` 后 **1 处、落在正确那一行**。

### 游戏里能做到什么延迟（诚实版）

- **单次"看→动"循环：2.4–3.6s**（截图 1.7s + OCR 0.8s + 点击 0.35s），带断言再 +0.2s，等稳定最多 +1.6s。
- **纯点击**（坐标已知、不校验）：0.32–0.38s —— 这已经是人类操作速度，但前提是"我已经知道点哪"。
- **做不到实时操控**：没有 root 就没有连续的触摸注入通道，`input tap` 是一次一次发的；也不存在"画面流"（`screenrecord` 只能整段录、熄屏还录不了）。所以**不要指望用它打动作游戏**（躲技能/连招），它适合"菜单式、回合式、步骤式"的操作。
- 想再快，方向是"减少感知次数"（一次找、连点几下）、"缩小区域"（region）、"复用树"（缓存），不是换 OCR 引擎。
