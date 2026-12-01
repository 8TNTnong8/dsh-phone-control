# dsh-phone

把"AI 操控这台安卓手机"从一堆临时 adb 命令，固化成 15 个有边界的工具。全部经验来自 K40（Android 12 / MIUI）与 K80（Android 16 / HyperOS）上的实测。

配套技能：`phone-control`（`%USERPROFILE%\.dsh\skills\phone-control\SKILL.md`）。

## 规则（写在代码里，不是口头约定）

- **主设备固定 K40**（`primarySerial: 23cddc72`）；K80（`704ad12`）只在明确需要时接入。
- **多台设备必须显式给 `serial`，永不猜**：`resolveSerial` 在"多台且未指定"时直接抛错并列出全部。
- **拟人化默认关**：`humanize` 配置或 `phone_mode` 打开；打开后点击落点在目标框内随机偏移、滑动走曲线变速、动作间隔随机化。
- **询问策略**：本会话是完全权限 → 每个新对话只问一次；其它权限 → 每次调用都问；判不出权限 → 退回每次问。状态按会话 id 隔离，进程重启清零。
- **只走 adb**：不建窗口、不抢本机前台、不碰相册（`com.miui.gallery` / `/sdcard/DCIM` 硬黑名单）、不改用户设置、不 root、不留常驻进程。
- **锁屏就不动手**：`tap`/`tap_text`/`swipe`/`type`/`open_app`/`deeplink` 在熄屏或锁屏时**直接返回 `LOCKED`**（`phone_key` 只放行 `wakeup`/`sleep`/`power`）。这是守卫，不是故障。

## 安装（link 方式，本机已装）

```powershell
# 1) junction 到 profile 的 node_modules
cmd /c mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-phone" "D:\deepseek\project\dsh-phone"

# 2) profile 的 package.json：dependencies 加 "dsh-phone": "link:D:/deepseek/project/dsh-phone"，
#    并把 "dsh-phone" 加进 dsh.profile.bundles
# 3) cordis.patch.yml 里 insert 一项，给配置
```

配置项（`Config`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉就一个工具都不注册 |
| `primarySerial` | `23cddc72` | 主设备序列号（K40） |
| `adbPath` | `''` | 留空则自动发现（含 `D:\工具\QtScrcpy*`、`%LOCALAPPDATA%\Android\platform-tools`） |
| `humanize` | `false` | 拟人化默认开关 |
| `headless` | `dim` | 接触手机时自动托管成息屏的模式：`off`/`dim`/`screenoff` |
| `headlessOnConnect` | `true` | 第一次用到某台设备时自动进息屏托管（收尾自动还原） |
| `maxUiNodes` | `140` | UI 树返回的节点上限 |
| `tapJitterPx` | `6` | 机器模式下的点击抖动像素 |

## 工具

| 工具 | 干什么 |
| --- | --- |
| `phone_devices` | 列设备与状态（`device`/`offline`/`unauthorized`） |
| `phone_shot` | 截图，作为图片附件返回（约 1.0s；带 `region` 约 0.85s）；`crop`/`scale` 出裁剪图省 token；`ocr:true` 顺手 OCR，返回文字+bbox（坐标已是画面空间）；可 `saveTo` 落盘 |
| `phone_ui` | 无障碍树：节点表/可点击节点/按文字描述过滤 |
| `phone_tap` | 点坐标或点节点（**内部上溯到 clickable 祖先**）；坐标按「画面」空间校验，越界直接拒绝；`verify:true` 比前后指纹+前台报 `changed`；`expectText`/`expectGone` 点完做 OCR 断言（容错 1 字），**失败先原地等 450ms 复判、再 ±16px 小步重试**，比 `changed` 可靠 |
| `phone_tap_text` | 按文字/描述/id 点的快捷方式；`expectText`/`expectGone` 同样可用（语义已点中真实控件，不重复点，只等界面画完再判） |
| `phone_swipe` | 滑动（方向/距离/起止点；尺寸自动按当前旋转的帧算，端点越界拒绝；拟人化=曲线+变速） |
| `phone_key` | 按键（`home`/`back`/`enter`/`wakeup`/`sleep`/… 或 `KEYCODE_*`） |
| `phone_type` | 输入 ASCII；中文传 `pinyin`，插件走"拼音→候选条→点候选"（2026-12-01 起可用，见下节） |
| `phone_open_app` | `包名` → 先 `resolve-activity` 解析真实入口再 `am start -n`（解析不到就报错并让你给 `包名/Activity`）；也可直接给组件 |
| `phone_deeplink` | 深链（中文输入不可用时的正路） |
| `phone_wait` | 等 Activity（350ms 轮询）或等文字（抓 UI 树） |
| `phone_state` | 状态：前台/亮屏/`locked`/型号/**帧＝inputspace＝logical、rotation、physical(自然)**/电量；`motion:true` 两帧差分 |
| `phone_shell` | 受限 shell（相册/整盘删除/卸载/刷机相关一律拒）；默认 60s、上限 300s，超时 kill 时返回已收到的输出并标 `data.truncated=true` |
| `phone_mode` | 拟人化开关 + 询问状态（按会话） |
| `phone_headless` | 息屏托管：`on`/`off`/`status`；默认 `dim`（背光 0、系统醒着、可截图可点），一键还原原设置 |
| `phone_diag` | adb 路径、设备、尺寸、临时文件；`cleanup:true` 清 `/data/local/tmp/dsh-*` 与本机临时图（保留息屏基线） |
| `phone_find` | OCR 找文字并直接给可点中心（默认顺带点击+校验）。`phone_ui` 是空树的游戏/画布界面靠它 |
| `phone_wait_idle` | 等画面静止（连续两帧差 < 阈值且持续 quietMs） |
| `phone_record` | 录屏（`screenrecord`→`pull`）：`seconds` 默认 8、`size` 默认 1280x720、`bitRate` 默认 6Mbps、`saveTo` 另存。锁屏/熄屏直接拒绝（会录成黑屏）。一次覆盖整段交互，比连拍截图便宜 |
| `phone_shots` | 连拍 1–4 张拼成**一张**联系表（2 张＝并排 2×1，最多 2×2），一次附件返回，省 ~79% 图像 token；每格给字节/耗时/与上一格的`变化量` |
| `phone_shot`（`region`） | 按预设区域截（`dialog`/`bottom`/`top`/`center` 或显式 {x,y,w,h}，比例制、竖横屏通用），小区域自动放大到 544 短边（不涨价） |

### 弹窗按钮：找出来，而不是猜坐标（2026-11-30 起）

`phone_find pick:"button"`（`phone_find` 的 `pick` 参数）把「弹窗上的按钮」当成一类目标：

- 从 OCR 行里筛出**短词按钮**（1–8 字，命中确认类 `確認/確定/完成/開始/領取/繼續/好…`、取消类 `取消/關閉/返回/稍後…`、泛用 `是/否/OK`）。
- 排序：确认类优先 → 文字精确优先（**1–2 字泛用词只认精确相等**，否则"這是說明文字"会被当成"是"）→ 更靠近屏幕水平中心 → 越靠右下。
- OCR 认不出（低对比度/浅底白字）时**退回无障碍树**：`Button/可点节点` 上的短文字也当按钮，结果标 `buttonSource:"a11y"`。
  实测：MIUI「分享密碼」二维码弹窗的「完成」OCR 一行都读不出来，但 a11y 有 `Button id=button1 text="完成" @(540,2228)` → 兜底给出的中心与真值逐像素一致。
- 横屏（rotation 1/3）**不做** a11y 兜底：bounds 是自然坐标，与帧不同轴，宁可报"没找到"也不给错坐标。

配套的 `expectGone` 是"弹窗关闭"的正规断言：点 `取消/確認` 后要求弹窗文字消失，比 `changed` 强——弹窗吞掉点击时 `changed` 仍为 true。

### 断言失败 vs 读不到（stage 区分，2026-11-30 起）

`expectTextOnScreen` 现在分三段报：

| `stage` | 含义 | 工具行为 |
|---|---|---|
| `capture` | 截图为空/无 PNG 头（典型：**FLAG_SECURE** 页面） | 返回 `verdict:"capture-blocked"`，**不重试、不诬告**，提示改用 `phone_ui`/`phone_tap_text` |
| `ocr` | 截图正常但 OCR 引擎失败 | 同上，`err:"OCR 不可用：…"` |
| `ok` | 读到了画面 | `found` 才是"屏上有没有这段文字" |

之前把三者混成 `ok:Boolean(best)`，于是"读不到"被报成"没找到"，实测在设置页返回时截图瞬时失败就误判成"动作没生效"。

### verify 的差异度量（2026-11-30 起）

`verify:true` 的 `delta` 不再用 RGB 平均差，而是**感知度量**：色相走环形距离、按两边饱和度加权（灰↔灰的色相抖动不算变化），饱和度差 0.30、明度差 0.15。
`phone_wait_idle` 也用它——所以「环境光/时钟秒数/渐变底图」不再让静止判断抖动。`sigDistance(a,b,{mode:'rgb'})` 保留旧语义做对照。

### 连拍拼一张：`phone_shots`（2026-12-01 起）

动作前/动作后/出错现场这类"要看好几张"的场景，用 `phone_shots` 把 1–4 张拼成**一张**联系表：

- 2 张 → **2×1 并排**（不是 2×2：2×2 会空掉半张画布，798×1752=842 token，而 798×879=422）；3–4 张 2×2、5–6 张 2×3、7–9 张 3×3。
- 每格保持原始画面比例（横竖混拼也不变形），按"左→右、上→下"排，**格 1 是最早的一张**。
- 连拍时逐张算`变化量`（相邻两格的感知差），`变化 0` 说明这段时间画面没动——比分别看两张图更省事。
- 省多少：宿主按 42px 格计费且**单张上限 1024 token**，1080×2400 单张就是 1024；2 张分开传 = 2048，拼版 798×879 = **422（省 79%）**；4 张分开 4096 → 拼版 842（省 79%）。
  （拼版自己在 text 里报账：`分开传≈2048 token（2×1024，已按宿主单张 1024 上限计）→ 拼版 422（省 79%）`。）
- 不打开字（编号会糊），格子编号靠文字说"格 N"；图片本体仍由附件传，`data.sheet` 带全部数字。

### 区域裁剪：`region`（2026-12-01 起）

`phone_shot` / `phone_shots` 都吃 `region`：`"dialog"` / `"bottom"` / `"top"` / `"center"`，或显式 `{x,y,w,h}`（帧空间的 px）。预设是**按比例**的（竖横屏通用）：`dialog ≈ 中间 88%×56%`、`bottom ≈ 底部 28%`。
小区域会自动放大到短边 544px（宿主对 <544×544 的图按该面积计费，放大**不涨价**但字更大更清楚）——`区域 dialog → [65,528 950x1344]，放大 1×`。
`crop` 与 `region` 同时给时 `crop` 优先。

### 等稳定再截图：`settle`（2026-12-01 起，默认关）

`phone_shot` / `phone_shots` / `phone_tap` / `phone_find` 都有 `settle:true`：

- 截图/断言前先等画面静止（连续两帧感知差 < 2，最多等 1.6s）；等不到就**如实报"画面一直在动"**，绝不无限等 Unity 动画。
- 报告会写明：`稳定：已静止再断言（差 0，等了 1684ms）`，或 `稳定：⚠️ 画面一直在动（差 48.12，等满 1600ms 就继续）——这一轮断言失败不等于动作没生效`。游戏里第二句很关键：弹窗翻页动画没停时的失败不算数。
- 不用 `settle` 时，断言前仍固定等 **200ms**（弹窗常在点击后 100–200ms 才画出来）；每个落点最多判 2 次，累计 4 个落点，仍是 `retried` 那套。

### 无障碍树复用（a11y cache，2026-12-01 起）

`uiautomator dump` 一次 2.5 秒，是很多动作的**真瓶颈**（`phone_find pick:"button"` 3.5s 里 2.5s 是 dump）。做法：

- 连读路径（`tapByQuery` / `waitFor` 文本 / `findText` 的兜底）会复用 20 秒内的树，**但必须先证明画面没变**：每轮只付一次裸帧（0.73s），用感知指纹比，`delta ≤ 1.5` 才复用。
- 实测：同一静屏 miss 2559ms → hit **729ms**（省 1.83s / 72%）；`phone_find` 连查两次 8663ms → **4308ms**。
- `phone_ui` 单次调用**不开缓存**（省不了 dump 反而多付一次指纹）；报告里会写 `树复用：3s 前读的，画面差 0`。
- 反例：读时钟/标题这类"每帧都不同"的屏，指纹差远超 1.5，缓存自然失效——不会拿旧树骗你。

### 中文输入：拼音 → 候选条（2026-12-01 起）

`input text` 送不了中文——Android 12 里非 ASCII 直接抛
`NullPointerException: Attempt to get length of null array`（实测，不是猜的）。
所以路只有一条：**敲拼音 → 截候选条 → OCR 挑出目标词 → 点它**。三步各自的坑：

1. **敲拼音**：这台的讯飞 24 键不吞中文（`input text nihaoma` 后候选条真出「你好吗」）。
2. **候选条在哪**：候选条贴在**输入法窗口上沿**。`dumpsys input_method` 里的
   `mInputMethodWindowVisibleHeight=929` 是那个上沿（2400−929=1471），一次 shell **≈108ms**。
   注意它**不是每次都打印**（实测间歇出现），所以要有兜底：拿不到就抓屏幕 52%–70% 那条带。
   不要再按"keyboard.top" 去猜——实测它有时读到 1200，而真正的候选行在 1507。
3. **读候选**：只用 OCR（一条 1080×~280 的带子，截图 0.8s + OCR 0.7s）。

**无障碍路径为什么不通（别再试第二次）**：输入法是**独立窗口**（`Window #8 InputMethod`），
`uiautomator dump` 只覆盖焦点应用窗口 → 候选条根本不在树里。实测同一时刻 dump 返回 115 个节点、
其中 **0 个 IME 节点**；而且 dump 本身 2.6s，比 OCR 带（1.5s）还慢。`phone_type{engine:"a11y"}`
保留着，但它会如实回报"键盘确实在（高 N px），但输入法窗口不进无障碍树"，方便你验证这条死路。

**实测（`phone_type{text:"搜索", pinyin:"sousuo"}`，K40）**：

```
已输入中文「搜索」：拼音 sousuo → 候选「搜索」@(108,1532)  引擎 ocr  3909ms
｜敲字 1908ms · 键盘高度 108ms · 截图 812ms · OCR 707ms · 点 370ms
```

其中"点"从 1406ms 降到 370ms，是把锁屏守卫从 `deviceState`（8 条 dumpsys ≈0.9s）换成
`lockProbe`（合并成 1 条 + 1.2s 缓存，冷 291ms、缓存 0ms）——守卫每一下 tap 都要过，值得。

## 坐标：一律用「画面」的帧空间

点按/滑动/截图用的都是**当前旋转后的帧**，而 `wm size` 报的是**自然尺寸**：

| 场景 | 自然尺寸（`wm size`） | 帧（能点的空间） |
|---|---|---|
| 竖屏 | 1080x2400 | 1080x2400 |
| 横屏（rotation 1/3） | 1080x2400 | **2400x1080** |

- `phone_shot` / `phone_state` 报的「画面 WxH」就是帧空间，**照它给坐标**；PNG 宽高与帧尺寸一致。
- `phone_tap` / `phone_swipe` 会先校验：坐标超出帧就直接返回
  `没有点：坐标 (500,5000) 超出当前画面 1080x2400（rotation 0，自然 1080x2400）…`，**不会静默点空**。
- 横屏时如果照竖屏尺寸给坐标，现在会立刻被拒；要按 `2400x1080` 给。
- **帧尺寸是实测的**：每次拿一次裸帧 `screencap` 读头里的宽高，不从 dumpsys 推。
  两个 dumpsys 字段**两个方向都会骗人**：竖屏时 `mCurRotation` 报 1（照它算会把帧当 2400x1080，合法竖屏坐标全被判越界）；
  B站全屏横屏时 `mCurrentOrientation` 仍报 0（照它算会把横屏帧当成竖的，横屏坐标全被判越界）。这条踩过两次，别改回去。
- `phone_tap {space:"physical"}` 只在竖屏(rotation 0)精确换算；**横屏/90°/270° 直接报错**，让你改用帧坐标——
  180° 与 0° 在 adb 层无法区分，差一个镜像就是点到屏幕另一侧。
- `phone_tap {verify:true}` 会在点后比"前台 Activity + 抽样帧指纹"，返回 `changed/delta/顶前顶后`：
  `校验：⚠️ 已点但画面与前台都没变 —— 可能没命中`。静态区域点不动也会如实报 `changed:false`。

## 息屏托管（headless）

要求（m03740）：**插件一接触手机，就把屏幕搞成"关着的样子"，但系统不能真睡**，而且不影响本机 DSH 的使用。

实现上只有一条可靠路子，因为它要同时满足"看起来灭 + 可截图 + 可点 + 不需要 PIN"：

| 模式 | 做了什么 | 结果 | 代价 |
| --- | --- | --- | --- |
| `dim`（默认） | 关自动亮度 → `screen_brightness=0`；`screen_off_timeout=2147483647`；`svc power stayon true` | 背光为 0、看着是灭的；屏幕仍工作 → 截图/读屏/点击/滑动全部正常；不碰锁屏，不需要 PIN | 屏幕面板仍在点亮（只是不发光），耗电比真断电高 |
| `screenoff` | 同上把亮度置 0，再 `dumpsys deviceidle disable` + `input keyevent KEYCODE_SLEEP` | 屏幕真的断电，系统不睡 | 截图可能全黑、读屏可能空、会停在锁屏（要 PIN）；没有 wakelock 时内核仍可能挂起 |

实测（K40，`node test/headless-probe.mjs`）：托管后亮度 0、`mWakefulness=Awake`、裸帧平均亮度与托管前完全一致（82.7 → 82.7，证明画面仍在渲染）、UI 树 169 节点、滑动帧指纹发生变化（事件真的送达）、截图 1828KB / 904ms；`off` 后亮度 672 / 自动 1 / 休眠 300000ms / 插电常亮 7，逐项回到基线。

**自动生效，但只对"碰屏幕"的工具**：`headlessOnConnect: true`（默认）时，`phone_shot / phone_ui / phone_tap / phone_tap_text / phone_swipe / phone_key / phone_type / phone_open_app / phone_deeplink / phone_wait` 第一次用到某台设备就自动进 `dim` 托管，一台只做一次。**只读工具不会触发托管**：`phone_devices / phone_state / phone_shell / phone_mode / phone_diag / phone_headless` 只看一眼不该把屏幕弄黑（实测 `phone_state` 前后亮度都保持 672，`phone_ui` 才把亮度降到 0）。

**自动还原**：插件被 dispose（DSH 重启/禁用插件）时，会对托管过的设备调 `headlessOff`；也可以随时手动 `phone_headless({action:'off'})`。基线存在设备侧 `/data/local/tmp/dsh-headless.json`，还原时原样写回亮度/自动亮度/休眠超时/插电常亮，然后删掉该文件。

**基线保护（踩过两次）**：
- `phone_diag({cleanup:true})` **不会删** `dsh-headless.json`（只清 `dsh-*` 的其它文件）—— 删了而屏幕还在 dim，下一次托管就会把 `brightness=0` 当成原始值记下来，之后就永远回不到 672。
- 宿主机侧另有一份备份 `%TEMP%\dsh-phone-baseline-<serial>.json`（第一次托管前写入）。设备侧文件被外力删掉时，用它兜底还原到真正的原始值。

**"不影响 DSH 的使用"**：整条路径只走 `adb`，不起窗口、不激活手机窗口、不移动本机鼠标；自测里用 `GetForegroundWindow` 比对首尾窗口，要求前台仍是同一个非我们进程的窗口。

## 自测

```powershell
node test/selftest.mjs                 # 真机全套 14 项（含 B站端到端、滑动两种模式、息屏托管）
node test/selftest.mjs --skip-bili     # 只跑离线/基础项
node test/selftest.mjs --lock-test     # 额外跑"熄屏→LOCKED"实验（跑完手机会停在锁屏，要重新解锁）
node test/selftest.mjs --device 704ad12 --keep
node test/plugin-wiring.mjs            # 装配 19 项（不开手机、不用重启宿主；含宿主 schema 子集校验）
node test/host-schema-check.mjs        # 宿主 register 的 schema 校验（16/16；改工具定义后先跑这个）
node test/frame-logic.mjs              # 坐标帧/越界拒绝/verify/超时语义 15 项
node test/new-caps.mjs                 # 空间换算/裁剪缩放/OCR/find/等稳定 18 项
node test/record-expect.mjs --skip-device # 容错匹配（不加 --skip-device 会真的录 2s 屏）
node test/hsv-diff.mjs                 # 差异度量：环形色相/灰↔灰/对称/rgb 兼容 10 项
node test/smoke-tools.mjs              # 用假 ctx 跑真机的新工具冒烟（非断言，打印结果）
node test/humanize.mjs                 # 拟人化数学 23 项（纯计算）
node test/headless-probe.mjs           # 息屏托管 7 项（dim 模式真机验证 + 还原）
node test/headless-auto.mjs            # 自动托管 8 项（只读不触发 / 碰屏才 dim / 收尾还原）
node test/lossless.mjs                 # 输出无损 9 项（宿主拒绝 undefined 之类的值）
node --run test                        # 串跑 schema → lossless → humanize → wiring → render-contract → selftest
```

12 项验收：adb/设备解析、状态、UI 树与可点击祖先、中文拒绝+替代、熄屏返回 LOCKED（opt-in）、打开 B站、点开视频、进详情页、**帧间差分判定在播**、不抢本机前台（Win32 `GetForegroundWindow` 首尾比对）、清理临时文件、**锁屏守卫**（纯判定 + 真机放行/拒绝）。末尾打印 `== 结果：N PASS / M FAIL ==`，失败退出码 1。设备当前锁屏时 B站那组会被跳过（`SKIP`），不会误报 FAIL。

两套自测：`test/selftest.mjs` 验真机，`test/plugin-wiring.mjs` 验装配（不需要手机也不依赖宿主重启），`test/host-schema-check.mjs` 验"宿主会不会收下这些工具定义"。

2026-12-01 新增的三套（都能 --skip-device 在无手机时跑）：	est/sheet.mjs（拼版 token 账与像素摆放，17 项）、	est/region-sheet.mjs（区域换算 + phone_shots 注册面，15 项）、	est/settle.mjs（等稳定的行为，3 项）。

## 实测中踩过的坑（代码与自测里都已防）

- **`output.schema` 必须是合法 JSON Schema，否则 16 个工具全部静默注册失败**（最贵的一个坑，查了几轮）：宿主的 `ctx.tools.register()` 会先跑 `assertSupportedJsonSchema()`，只认 `type/oneOf/properties/required/additionalProperties/items/enum/const` + 注解 `description/title/default/examples`。本项目原来给的是"属性表" `{ ok:{type:'boolean'}, text:{…}, data:'json' }`，被当成非法关键字 → 每个 `register()` 都抛 `output.schema.ok is not a supported keyword`，而我的 catch 只写 `logger.info`，于是插件"加载了但一个工具都没有"（加载戳显示 `apply-enter` 正常、`registered 0/16`）。现在 `outputSchemaToJsonSchema()` 会把属性表包成 `{ type:'object', properties, required? }`；`test/host-schema-check.mjs` 与 `plugin-wiring.mjs` 第 19 项都钉这条。
- **`swipeSegments()` 返回 `{ segments, path }`（对象），不是数组**：`swipe()` 里曾写成 `for (const p of segments)` → `segments is not iterable`，于是机器模式和拟人模式的滑动**全都抛错**（自测里当时没有滑动用例，才漏到第 3 轮）。而且每段时长要用计划里的 `p.ms`（拟人化各段不等），不能拿 `durationMs / 段数` 平均掉。现在自测第 14 项专门钉这条：机器 1 段直线、拟人 3–5 段带弯，且两种都必须真的推动画面。
- **`execOut()` 只拼一次 `exec-out`**：调用方传的是 `['screencap','-p']`，不要再带 `exec-out`，否则命令变成 `adb -s X exec-out exec-out screencap -p`，输出不是 PNG（表现为"PNG 头校验失败"，乃至帧间差分恒 0）。
- **`topActivity()` 返回 `{ activity }`，不是 `{ topActivity }`**（`via:'focus'|'stack'`）。自测里写错字段会静默变成 `undefined`，导致"是否进入详情页"判定失效。
- **`dumpsys activity activities | grep topResumedActivity` 在 MIUI/HyperOS 上永远空**：先试 `dumpsys window | grep mCurrentFocus`（解析 `u0 pkg/act`），回退 `dumpsys activity top | grep ACTIVITY`——**第一行才是栈顶**。
- **带引号的 grep 经 adb→sh 会被吃引号**：`grep -E "a|b"` → `/system/bin/sh: mScreenOn: inaccessible or not found`。只用无引号单 token grep，或整段抓回来在 JS 里解析。
- **真视频卡 vs 广告卡**：真卡 `content-desc` 是 `视频,<标题>,6.9万观看,40弹幕,时长2分钟34秒,UP主…`；广告/活动卡只有 `视频,<标题>`（例 `视频,Jimmy Choo携手…`），**点它不会进详情页**。判据：`/^视频,/` 且含 `观看|弹幕|时长`，再按面积从大到小逐个试。
- **播放器框不能取"顶部最大块"**：整窗根节点 `[0,0]-[1080,2276]` 也满足"顶部大块"，算出的点是屏幕中部的评论区 (540,1138)。必须排除 `area > 0.5×屏面积` 的节点；正确框是 `[0,80]-[1080,688]`，点 (540,384) 开播。
- **点播要"点一次 + 多轮探测"**：缓冲要 1–3s，探测到 0 就补点，正好把刚起来的播放按成暂停。一轮只点一次，再最多 5 次探测（间隔 1.2s）。
- **BACK 的语义**：详情页/「我的」页按一次 BACK 回首页 feed；按多了会直接退出 B站（前台变 Launcher）。判"回到 feed"要看 **UI 树里出现真卡**，不看 Activity 名。底部导航 `desc="首页,5之1,标签"` 的可点区只有 8px 高，点中心无效。
- **"抢没抢前台"按进程名判**：`GetForegroundWindow` → `GetWindowThreadProcessId` → 进程名，只有落在 `node/powershell/pwsh/adb/cmd/conhost/windowsterminal/wt` 才算抢。只比窗口标题会误报（用户自己切标签页就 FAIL）。
- **改含中文的源码别用 PowerShell**：`Get-Content -Raw | Set-Content`（或 `[IO.File]::WriteAllText`）会让 PS 5.1 按 ANSI 读 UTF-8，中文变乱码、引号被转全角，报 `SyntaxError: Invalid or unexpected token`。用编辑器/写文件工具整文件重写。
- **PowerShell 字符串里 `"$_:"` 会被当驱动器引用**（`ParserError: 变量引用无效`），写 `"${_}:"`。
- **工具返回值必须是"无损 JSON"**：宿主对 `execute()` 的返回值做严格校验，出现 `undefined` 就整次调用失败（`tool "phone_deeplink" returned invalid output: value is not lossless JSON`）。现在 `defineToolCompat` 的出口统一跑 `toLosslessJson()`：丢 undefined/函数/symbol、NaN/Infinity→null、Date→ISO、Buffer→base64、循环引用→`"[circular]"`，但**保留 `imageAttachment` 原样**（render 要用它出图）。
- **`uiDump` 会遇 `ERROR: could not get idle state.`**：页面有动画（B站搜索页/详情页）时 uiautomator 等不到空闲，exit 1 且不生成文件。现在按计划重试（普通 3 次 + `--compressed` 2 次），仍失败返回 `reason:"not-idle"` 并提示"先让页面静下来（暂停播放/按 BACK）或直接用 phone_shot"。
- **启动/深链后立刻读前台会读到 Launcher**：改用 `topAfterLaunch()` 每 250ms 轮询到真 Activity（打开应用、深链、等待都走它）。
- **`typeText()` 必须返回 `sent`**：工具层读 `r.sent.length`，不返回就是 `Cannot read properties of undefined (reading 'length')`。
- **`phone_diag({cleanup:true})` 曾经根本没实现**（SKILL 里写了、代码里没有）；现在真删 `/data/local/tmp/dsh-*`（保留基线文件）+ 本机临时截图，并回报 `清理: 已删 N 项`。
- **改 profile 的 `cordis.patch.yml` 有代价**：用 PowerShell `Substring` 裁剪写坏过一次（变成 0 字节）。改它只用 edit 工具或 Node 脚本改，且先备份。
- **热重载不用重启 DSH**：往 profile 的 `cordis.patch.yml` 追加一行注释、**保持 6 秒**再写回原样，宿主会在同一进程内重载插件（加载戳出现新的 `registered 16/16`）。1 秒不够。

- **自动亮度开着时，`screen_brightness` 会自己漂**（实测 672↔680）。所以"还原基线"只保证"回到非 0 且模式一致"，自测里按 ±60 容差判，不做逐字节相等。
- **基线只在"已经黑着"时才信宿主备份**：设备侧基线文件被 cleanup 删掉后，若当前亮度 > 0 说明屏幕是正常态，就用当前读数当基线；只有当前亮度 = 0（还被托管着）才回退到 `%TEMP%\dsh-phone-baseline-<serial>.json`。

## 已知限制（诚实写在这）

- **本机无 root**：`sendevent`/直接读 `/dev/input` 必定被拒，没有"真手指"的路子。只有 `input tap/swipe`（帧空间生效、不自带命中校验），所以才有坐标校验与 `verify`。
- **OCR 只认屏幕上渲染出来的字**：语言包只有 `zh-Hans-CN`；中文识别结果字与字之间常被插空格（插件匹配前会去空白）。游戏美术字、极小字号、旋转文字会漏。

- **`input text` 不能直接送中文**：非 ASCII 会抛 `NullPointerException`（实测 Android 12）。中文只能靠"敲拼音 → 读候选条 → 点候选"，见「中文输入」一节。
- **"视频在播"只能靠帧间差分**：B站不注册 MediaSession，播放面也不在无障碍树里；`motionScore ≥ 2.0` 才算在动。静止画面（如纯色镜头）会误判为暂停，需要时多看一帧。
- **瞬时控件抓不到**：`uiautomator dump` 冷启约 9s、热 3s，播放器控制条 3s 就隐了，这类东西只能截图。
- **锁屏不猜**：`locked=true` 就停下等用户解锁，工具不会尝试密码/图案。
- **权限探测**：已打通 `permissionPresets.permissionState(exec.agent.session)` → `{preset:"danger-full-access",…}`（`current(session)` 也行）。**必须传 session 对象**：传 session id 字符串会被当 preset 名（`unknown preset "session-…"`），传 `exec.agent` 会 `session.snapshotEvents is not a function`；`derive()` 给的是宿主默认 `workspace-write`，不是本会话。判不出时仍退回"每次问"。

## 速度与准确度：实测数字（2026-12-01，`test/bench.mjs`）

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
| `phone_find` 带 `region`（快路径，2026-12-01 后） | **1.77s** | 同一屏同一块区域：改造前 3.44s |
| `uiDump` 复用（画面没变） | **0.76s** | 比不复用省 1.8s（`reused=true, delta=0`） |
| `phone_find` 连查两次 | **8.7s → 4.3s** | 第二次命中缓存 |
| 整屏 `phone_shot` | **0.98s** | 改造前 1.68s；文件也从 3.55MB 降到 1.77MB（不再带 alpha） |
| `region:"bottom"` 截图+裁 | **0.84s** | 1080×672 / 536KB；改造前 1.9s |
| `phone_shots` 2 张（截图×2 + 拼版） | **3.6s** | 拼版 422 token vs 分开传 2048（省 79%） |

结论：**"找字"已经不再是瓶颈，dump 和截图是**。想更快只有一条路——少 dump、少整屏截图（用 region/拼版/缓存）。

### 截图快路径：裸帧拉回来、主机侧裁（2026-12-01 第 1 批）

`screencap -p` 慢的**不是传输，是设备端把整屏压成 PNG**：整屏 3.55MB 要 1.80s，而裸帧 10.4MB 只要 0.77s。所以改成：

```
裸帧 screencap（0.77s，10.4MB RGBA）→ 主机裁块 + 丢 alpha（85ms）→ 编码 PNG → OCR
```

`lib/png.js: rgbaToRgb()` + `lib/device.js: capturePng()`；`phone_shot`/`phone_shots`/`ocrScreenshot`/`expectTextOnScreen` 全部走它。实测（`test/fastpath.mjs`，同一块 940×1080）：

| 链路 | p50 | 结果 |
| --- | --- | --- |
| 改造前（整屏 PNG → 主机解码 → 裁 → 再编码） | 2.75s | 3.55MB 传回来后还要解码 |
| 改造后（裸帧 → 主机裁 → 编码） | **1.62s** | 快 41% |

代价与边界：
- 传的是 10.4MB 裸帧（USB 上 0.77s），**手机端不压图**，所以 CPU 更省、也不需要 root；
- FLAG_SECURE 页面裸帧同样拿不到 → 失败时自动回退旧路径，好让调用方拿到"被 FLAG_SECURE 保护"那句明确的错；
- OCR 固定成本 ~0.75s（WinRT 引擎启动，与图大小无关），所以快路径的地板就是 **~1.6s/趟**；想再快得改 OCR 后端，不是改截图。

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

- **单次"看→动"循环：1.6–2.4s**（裸帧快路径截图 0.86s + OCR 0.75s + 点击 0.35s），带断言再 +0.75s，等稳定最多 +1.6s。改造前是 2.4–3.6s。
- **纯点击**（坐标已知、不校验）：0.32–0.38s —— 这已经是人类操作速度，但前提是"我已经知道点哪"。
- **做不到实时操控**：没有 root 就没有连续的触摸注入通道，`input tap` 是一次一次发的；也不存在"画面流"（`screenrecord` 只能整段录、熄屏还录不了）。所以**不要指望用它打动作游戏**（躲技能/连招），它适合"菜单式、回合式、步骤式"的操作。
- 想再快，方向是"减少感知次数"（一次找、连点几下）、"缩小区域"（region）、"复用树"（缓存），不是换 OCR 引擎。

## 认出自己在哪一页：`phone_page`（2026-12-01）

游戏的活动入口是**轮播**的：同一页在两次截图里，卡片位置、数量、甚至有没有这张卡都不一样。所以"用坐标/布局认页"必然失效——上一轮在實機上就是这么点错的。

本插件的做法：**只记"这一屏上有哪些字"，一点位置都不记**。

```
phone_page action=learn    name="大廳"      # 学一页（OCR → 抽锚点）
phone_page action=identify                   # 现在这屏像哪一页
phone_page action=goHome   name="大廳"      # 反复 BACK 直到认出它
phone_page action=list / action=forget name="大廳"
```

规则（`lib/identity.js`）：

- 锚点 = 有辨识度的文字（2–14 字）：去掉「返回/確認/取消」这类到处都有的词、纯数字、`體力111/240` 这种**标签+数值**（数值会变，混进锚点会让同页不同帧认不出来）；
- 判定 = 命中数 ≥3 **且** 比例 ≥0.6；长度 ≥5 的锚点容 1 个 OCR 字错（短词不放宽容错，否则「大廳」「大聽」会互认）；
- `learn` 时**裁掉顶部 4.5%**（状态栏的时间/电量/网速每次都不同，是上一版认页不稳的主因）。

实测（K40 + 系统设置 App）：

| 动作 | 结果 |
| --- | --- |
| `learn 設定首頁` | 14 个锚点（OCR 2.9s） |
| `identify`（同一页） | **13/14 命中 = 93%** |
| `learn 藍牙頁` → `identify` | **8/8 = 100%**（次选「設定首頁」7%） |
| `goHome 設定首頁` | 1 次 BACK 回到该页 |

## 点"入口"：`phone_enter` 三段式

```
phone_enter text="藍牙" expectText="裝置名稱"
```

1. **OCR 找字点**（带断言，失败最多 4 次小步平移重试）；
2. 不行再走**无障碍树**按文字点（普通 App 有节点；Unity 画布没有，自然失败）；
3. 还不行**滑一下列表再找**（列表里的入口常常在屏幕外）。

实测：`藍牙` → 命中 (130,499)、断言「裝置名稱」已出现 ✓。
反例同样有价值：在蓝牙页用 `phone_enter text="返回"` → 三段全失败并明确说"这不是一段文字+一次点击能触发的"（BACK 是系统键，屏上没有这几个字），**而不是假装点了成功**。

## 等它出现再点：`phone_wait thenTap`

```
phone_wait text="藍牙" thenTap=true expectText="裝置名稱" timeoutMs=8000
```

动态入口的正解：每轮只截一块（`region`）找目标，**找到的那一刻立刻点**，不会出现"截图里看见了、点下去已经轮走了"。
实测：第 1 轮命中并点击（含截图+OCR+断言 9.5s），断言「裝置名稱」✓。

### 输入法两条路（2026-12-02 起）

- **拟人关（默认）→ ADBKeyboard**：`phone_mode{human:false}` 把默认输入法切成 `com.android.adbkeyboard/.AdbIME`；`phone_type` 走 `am broadcast -a ADB_INPUT_B64 --es msg <base64>`，一次广播塞整串（实测 **≈0.5s/串**，中文/emoji 都行）。输入法保持 ADBKeyboard，直到拟人开。
- **拟人开 → 普通中文输入法**：`phone_mode{human:true}` 切回讯飞/搜狗（实测注入的拼音会被它们当组合串）；`phone_type` 走"拼音 → 候选条 OCR → 点候选"（实测 **≈3.1s/词**）。
- 随时切换；`engine` 可强制 `pinyin`（C）或 `adbime`（A）。
- 前置：ADBKeyboard 要在手机上装好（MIUI 的 USB 安装默认被拒：`INSTALL_FAILED_USER_RESTRICTED`），并把 `com.android.adbkeyboard/.AdbIME` 加进"已启用的输入法"。
- 实现：`lib/device.js` 的 `imeCurrent/imeSet/adbImeReady/typeAdbIme/imeEnsureNormal`（ADBKeyboard 提交是异步的，切走太早会丢文本，所以默认不还原、由 `phone_mode` 统一切）。

## 失败语义、敏感页与入口点击（2026-12-02）

三件事一律先说结论，再说证据：

### 1. 失败现在有统一语义

以前每个工具自己返回 `stage`/`verdict`/`err`，调用方要读好几个字段才知道"该重试还是该换路"。现在所有工具的失败都多一行：

```
｜失败类型：not-found（没找到目标 / 缺参数）｜可重试：是｜建议：换词/换区域再找…
```

- 分类在 `lib/classify.js`：`not-found` / `assert-failed` / `capture-blocked` / `secure` / `locked` / `no-device` / `adb-error` / `timeout` / `canvas-thin` / `keyboard-overlap` / `unknown`。
- **只有 `not-found` / `assert-failed` / `timeout` 可重试**；`secure` / `capture-blocked` / `locked` 重试只是白花时间（`withRetry` 对它们直接放弃）。
- 两条是实测抓出来的：`inaccessible or not found` 是 **adb 参数拼错**（不是页面上没这个字）、`could not get idle state` 是 **超时**（不是找不到）——分类顺序错了会把"修 adb"误导成"换词再找"。

### 2. 敏感页要问用户，而且"同意也没用"

FLAG_SECURE 页面 `screencap` 返回 0 字节，**adb 侧没有旁路**。所以 `phone_shot`/`phone_shots`/`phone_read` 命中它时返回 `needConsent:true` + 一段提问文案，而不是自己偷偷降级读无障碍树：

- 完全权限（`danger-full-access`）的对话**只问一次**，允许后本对话内有效；其它权限**每次问**；换对话重新计（scope 是 session 键，文件在 `%TEMP%\dsh-phone\consent-<serial>.json`）。
- 调用方要带 `allowSecure:true` 才算"用户已同意"；同意后这页**依然截不到**，工具会明说"改用 `phone_ui`/`phone_tap_text`"，不会假装成功。

### 3. `phone_enter` 改成无障碍优先

以前它是 OCR 先行（画布界面友好，普通 App 白付 1.5s）。现在三段：**①读树按文字点 ②再 OCR ③滑动后重试**；画布包名会被记 10 分钟（这段时间不再为它读 2.6s 的 dump），普通 App 页面不会再被当成画布反复白读。

- 实测（设置 App）：`phone_enter{text:"螢幕"}` → `[无障碍] 点了「螢幕」(724,348) 5209ms ✓`；`phone_enter{text:"藍牙"}` 在列表已滚过它的页面上如实报三段失败 + 失败类型，不再假装点了。
- 坑：树 0 节点时**不能**记成画布（转场/掉帧也会 dump 出空树），否则那 10 分钟里同一 App 的无障碍全被跳过。已加 `dump.nodes.length > 0` 这个前提。
