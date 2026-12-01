---
name: phone-control
description: 用 dsh-phone 插件操控本机 USB 连接的安卓手机（截图/读屏/点击/滑动/输入/深链/等条件/校验播放）。当要"控制手机打开某应用、点某条内容、看页面、验证视频真的在播"时读它。
---

# phone-control

dsh-phone 插件把 n 次实测（K40 / K80，Android 12 与 16）压成 16 个工具。**先读规则，再动手**：这里的每一条都来自踩过的坑。

## 设备规则（不许含糊）

- **主设备固定 K40**（配置 `primarySerial: 23cddc72`）。K80（`704ad12`）只在用户明确要求时接入。
- **多台设备同时在线时必须显式传 `serial`，不要猜**。不确定就先 `phone_devices` 列一遍。
- `phone_devices` 里的 `state` 不是 `device` 的（`offline`/`unauthorized`）直接报给用户，别硬试。

## 坐标口径（最容易出人命的一条）

- 点按/滑动/截图都用**当前旋转后的帧**；`wm size` 的自然尺寸在横屏时会骗人（竖 1080x2400 → 横 **2400x1080**）。
- `phone_shot`/`phone_state` 报的「画面 WxH」就是帧空间，**照它给坐标**；`phone_tap` 越界会直接报 `超出当前画面`，别硬试。
- `space:"physical"` 只在竖屏(rotation 0)换算；**横屏/90°/270° 直接报错**（不猜镜像，差一个镜像就是点到屏幕另一侧）。
- **帧尺寸是实测的**（裸帧头），别用 dumpsys 推：竖屏时 `mCurRotation` 报 1、B站全屏横屏时 `mCurrentOrientation` 仍报 0——两个字段两个方向都会骗人。`rotation` 只有竖(0)/横(1)。
- 想确认"这一下到底有没有用"：`phone_tap {verify:true}`，看 `changed/delta`；`changed:false` 就是没命中或点在静态区。

## 五条硬约束

1. **只走 adb**：不启动 scrcpy 之类的窗口，不抢本机前台焦点（工具本身不会建窗口；也不要为此去开任何 GUI 程序）。
2. **不碰相册**：`com.miui.gallery` 与 `/sdcard/DCIM` 是硬黑名单，`phone_shell` 会直接拒。用户说过里面有没删的遗留文件。
3. **不改用户设置**：不动亮度/音量/Wi-Fi/锁屏。需要看设置页就只读。
   - 唯一的例外是**输入法**：`phone_mode` 切换拟人开关时会顺带切输入法（关→ADBKeyboard、开→讯飞/搜狗），这是设计行为，别自己再 `ime set`。
4. **不 root、不留常驻进程**：只用 shell 权限；跑完 `phone_shell` 的东西要自己删，收尾用 `phone_diag {cleanup:true}`。
5. **LOCKED 就停手**：`phone_state` 返回 `locked=true`（熄屏或停在锁屏）时**不要盲点**，先 `phone_key {key:"wakeup"}` 并告诉用户需要解锁；锁屏密码不该由工具猜。**插件已强制**：`phone_tap`/`phone_tap_text`/`phone_swipe`/`phone_type`/`phone_open_app`/`phone_deeplink` 在锁屏时直接返回 `LOCKED`（`phone_key` 只放行 `wakeup`/`sleep`/`power`，其余按键也拒），所以遇到 `LOCKED` 不是 bug，是守卫。

## 息屏托管（默认开：屏幕看着是灭的，但系统必须醒着）

要求（m03740）：**插件一接触手机就让屏幕"关着"的样子，但手机内并没有真息屏，且不影响本机使用。**

- 默认 `headlessOnConnect: true` + `headless: "dim"`：**只有"碰屏幕"的工具**（`phone_shot / phone_ui / phone_tap / phone_tap_text / phone_swipe / phone_key / phone_type / phone_open_app / phone_deeplink / phone_wait`）第一次用到某台设备时自动执行——关自动亮度、`screen_brightness=0`、`screen_off_timeout` 拉满、`svc power stayon true`。结果是**背光 0（看着灭）但屏幕仍工作**：截图、读屏、点击、滑动全正常，**不碰锁屏、不需要 PIN**。
- **只读工具不触发托管**：`phone_devices / phone_state / phone_shell / phone_mode / phone_diag / phone_headless` 只查状态不会把屏幕弄黑（实测 `phone_state` 前后亮度都还是 672，`phone_ui` 才降到 0）。
- 收尾自动还原：插件 dispose（DSH 重启/禁用）会对托管过的设备调 `headlessOff`；也可以随时手动 `phone_headless {action:"off"}`，逐项写回亮度/自动亮度/休眠超时/插电常亮。基线在设备侧 `/data/local/tmp/dsh-headless.json`，宿主机侧另有一份 `%TEMP%\dsh-phone-baseline-<serial>.json` 兜底；**`phone_diag {cleanup:true}` 不会删基线文件**（删了就会把 0 错记成原始亮度）。
- **不要用 `phone_key {key:"sleep"}` 代替它**：那是真断电 → 守卫返回 `LOCKED`、截图变黑、还会停在锁屏要 PIN。QtScrcpy 的"自动息屏"走的是 SurfaceFlinger `setDisplayPowerMode(OFF)`（真断电，dex 里能看到 `getInternalDisplayToken`/`POWER_MODE_OFF`），它靠自建虚拟显示继续出图；我们只走 adb + `screencap`，**不能照抄**。
- 只有用户明确说"屏幕必须真的断电"时才用 `phone_headless {action:"on", mode:"screenoff"}`，并先讲清代价（截图可能黑、会停在锁屏、需人工解锁）。
- 想确认当前是哪种状态：`phone_headless {action:"status"}`。验证逻辑没坏：`node test/headless-probe.mjs`（7 项）、`node test/headless-auto.mjs`（8 项）。

## 插件改了怎么让它生效（不用重启 DSH）

往 profile 的 `C:\Users\8TNTnong8\.dsh\profiles\desktop\cordis.patch.yml` **追加一行注释、保持 6 秒、再写回原样** → 宿主在同一进程内热重载，`%TEMP%\dsh-phone-load.log` 会出现新的 `stage=registered 16/16`。1 秒不够。`dsh` CLI 没有热重载命令。

工具返回值必须是**无损 JSON**（真机上踩过 `value is not lossless JSON`）：`execute()` 出口已统一跑 `toLosslessJson()`，`undefined` 会被丢键，`imageAttachment` 原样保留。

## 拟人化模式（默认关）

`phone_mode {humanize:true}` 打开后：动作间隔与停留随机化、点击落在目标框内随机偏移而非正中、滑动走 3–5 段曲线且起止变速、输入分块。默认关；**开之前按插件的 `ask` 提示问一次**：

- 本会话权限是**完全权限**时，每个新对话只问第一次，之后不再问；
- 其它权限（只读/工作区写）**每次调用都要问**；
- 插件判不出权限时**一律退回每次问**。

用户点头的"开"只在本次会话有效；用户说关、或任务结束就复位。

开启后**滑动会变成 3–5 段带弧线的分段滑动**（机器模式是 1 段直线），一次滑动耗时从约 0.6s 涨到约 1s；点击落点会在控件框内缩 22% 的范围里随机，而不是正中。需要"一次划到底"的确定性操作（例如精确滚动到某个位置）时，把拟人化关掉再滑。想验证这套逻辑没被改坏：`node test/humanize.mjs`（23 项纯计算，不用手机）。

## shell 与启动

- `phone_shell` 默认 60s、上限 300s。长命令显式给 `timeoutMs`；被 kill 时返回**已收到的输出**并标 `⏱ 超时（… 命令可能还在手机里继续跑）`——看到 `exit=null` 不要以为手机死了。
- `phone_open_app` 给纯包名时会先 `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER` 解析真实入口；**解析不到就报错**（别指望 monkey，实测 `com.v2ray.ang` 会被小米商店接走）。这种情况直接给 `包名/.Activity`。

## 找字与等稳定

- `phone_ui` 是空树（Unity/游戏/画布）：`phone_find {text:"确认"}`——OCR 命中后直接给中心并点下去。中文连着写（插件会去掉 OCR 插的空格），只认渲染出来的字（语言包只有 `zh-Hans-CN`）。
- 动画没停时截图/点击会飘：`phone_wait_idle {timeoutMs:8000}` 等连续静止再动手。
- `phone_shot {crop:{x,y,w,h}, scale:0.5}` 出裁剪小图省 token；`{ocr:true}` 一次拿到同帧的文字+bbox。

## 常用配方

**打开应用并点开一条视频（B站为例）**

- 先确保在「推薦」tab：顶部 tab 是真可点的大区域（`推薦,6之2,标签` ≈ [183,234 146x99]），底部「首页」标签只有 8px 高、点不动。B站会记住上次的 tab（停在「追番」时首页没有任何视频卡）。

1. `phone_state` — 先确认 `locked=false`、`topActivity`、`size`（有 override 时用 override 尺寸）。
2. `phone_open_app {app:"tv.danmaku.bili"}` → 约 0.9s 起，`monkey` 走 LAUNCHER。
3. `phone_ui {filterClickable:true, maxNodes:60}` → 首页卡片是可点击 `ViewGroup`，`content-desc` 形如 `视频,标题,播放量,弹幕`。
   - **只认真视频卡**：`/^视频,/` 且含 `观看|弹幕|时长`。只有 `视频,<标题>` 的是广告/活动卡，**点了不进详情页**。
   - 别指望底部导航："首页"那个可点区只有 8px 高，点中心无效；从详情页或「我的」页按一次 `back` 就回 feed（按多了会退出 B站）。
4. `phone_tap {desc:"视频,"}`（或 `{text:"..."}`、`{x,y}`）——**它内部会上溯到 `clickable=true` 的祖先再点**；直接点 TextView 的 bounds 往往没反应。
5. `phone_wait {activity:"detail", timeoutMs:12000}`（350ms 轮询，比抓 UI 树快 30 倍）。确认"真的换了页"用 `phone_state` 的 activity，别只等文字。
6. 详情页**默认是暂停的**：先 `phone_ui` 找播放器框（**必须排除整窗根节点**：`area < 0.5×屏面积`、`y1 < 0.15h`、`y2 > 0.2h`、`w > 0.8w`，取面积最大者；正确框通常是 `[0,80]-[1080,688]`），再 `phone_tap {x:540,y:384}`。
7. 判"真的在播"**只能靠两帧差分**：B站这版不注册 MediaSession，播放面也不在无障碍树里。`phone_state {motion:true}` 返回 `score`，`≥2.0` 才算在动。
   - **点一次就够，别急着补点**：缓冲 1–3s 内再点一下会把刚起来的播放按成暂停。正确节奏是"点一次 → 每 1.2s 探一次、最多 5 次 → 仍不动才再点"。

**中文输入：两条路，跟着拟人开关自动切（2026-12-02 起）**

- **拟人关（默认）→ ADBKeyboard 广播**：`phone_mode{human:false}` 会把默认输入法切成 `com.android.adbkeyboard/.AdbIME`，`phone_type` 发 `am broadcast -a ADB_INPUT_B64 --es msg <base64>`，一次塞整串（实测 **≈0.5s/串**，中文/emoji 都行，中文不必给拼音）。
- **拟人开 → 普通中文输入法（讯飞/搜狗）**：`phone_mode{human:true}` 切回去，`phone_type{text, pinyin}` 走"拼音 → 候选条 OCR → 点候选"（实测 **≈3.1s/词**；注入的拼音会被讯飞当组合串，百度不行——插件按 讯飞>搜狗>其它 顺序挑）。
- **注意事项（给别人/别的对话看的）**：
  - 拟人关时输入法会**一直停在 ADBKeyboard**：手机上看到的是黑色无键键盘、没有中文候选，这是"直接走 ADBKeyboard"的代价；要还给人用就发 `phone_mode{human:true}`，别自己去 `ime set`。
  - ADBKeyboard 的提交是**异步**的：广播后立刻切走输入法会丢文本（实测 100ms 就丢）。所以插件是"切好再广播、等 260ms、不还原"；自己写脚本也别抢。
  - 前置条件：手机上得装 ADBKeyboard 并把它加进"已启用的输入法"。MIUI 的 `adb install` 会被 `INSTALL_FAILED_USER_RESTRICTED` 拒（USB 安装开关没 SIM 打不开），可行路径是 push 到 `/sdcard/Download/` → `am start -a android.intent.action.VIEW -t application/vnd.android.package-archive -d file:///...`，在安装器里点「允許殼層安裝」+「已了解風險」；**这个授权一旦给过，后续再触发同一条意图会直接装**。
  - `engine` 可强制：`pinyin`（C）／`adbime`（A）／`auto`（默认按拟人开关）。
- 兜底仍是深链：`phone_deeplink {uri:"bilibili://search?keyword=minecraft"}`（约 208ms，不依赖输入法）。

**截图与瞬时控件**

- `phone_shot` 约 1.0s（`region` 只截一块约 0.85s，2026-12-01 起走裸帧快路径）；想要附件之外的落盘用 `saveTo`。
- 播放器控制条 3 秒自动隐藏，而 `uiautomator dump` 冷启 9s、热 3s —— **永远慢一拍**，这类东西只能截图看。

**等页面**

- 等 Activity：`phone_wait {activity:"..."}`（快）。
- 等文字：`phone_wait {text:"..."}`（要走 UI 树，慢，超时给够）。

## 排查

- `phone_diag` 返回 adb 路径、设备表、尺寸/density、临时文件；`{cleanup:true}` 清手机侧 `/data/local/tmp/dsh-*` 与本机临时 png。
- 截图"Unsupported or malformed image data"：**不要用 PowerShell 重定向接 `exec-out`**（PS 5.1 会把二进制写坏）；插件内部已用 spawn 管道处理，自己手写时用 `phone_shot {saveTo:...}`。
- `dumpsys` 里带引号的 grep（`grep -E "a|b"`）经 adb→sh 会被吃引号，`|` 变管道语法错；插件只用无引号的单词 grep，自己写 `phone_shell` 时也照做。
- 取前台 Activity 时注意：`dumpsys activity activities | grep topResumedActivity` 在 MIUI/HyperOS 上**永远空**。可行的是 `dumpsys window | grep mCurrentFocus`，回退 `dumpsys activity top | grep ACTIVITY`（**第一行才是栈顶**）。`phone_state` 已包好，别自己拼。
- 判断"有没有抢本机前台"要按**进程名**（`node/powershell/pwsh/adb/cmd/conhost/windowsterminal/wt`），不要比窗口标题——用户自己切标签页会让标题比对误报。
- 想改插件的源码：**不要用 PowerShell 的 `Get-Content -Raw | Set-Content`**（PS 5.1 按 ANSI 读 UTF-8，中文变乱码、引号变全角，报 `SyntaxError: Invalid or unexpected token`）；用编辑工具整文件重写。
- 装好了但工具表里没有 `phone_*`：插件是宿主启动时加载的，**必须重启 DSH**；代码正确性用 `node test/plugin-wiring.mjs` 先验（18 项，不开手机也能跑）。

## 录屏与断言（2026-11-30 新增）

- phone_record{seconds} 录一段（默认 8s、1280x720）；锁屏/熄屏会拒绝。用它看'弹窗什么时候冒出来'，比连拍截图便宜。
- phone_tap{expectText:'要出现的文字'} 点完做 OCR 断言：**changed=true 只说明画面变了，不等于点中了目标**（弹窗吞点击时也一样）。中文 OCR 误读（決戰→法戰）靠容错匹配容忍 1 字。
- 注意首页/任务面板这类'覆盖层'：断言失败先 phone_shot{ocr:true} 看有没有弹窗。

## 省 token 与"别拿旧图下结论"（2026-12-01）

- **多张图拼一张**：`phone_shots {shots:2, gapMs:400}` → 一张联系表（2 张＝并排 2×1），比分开传省 ~79%（2048→422 token）。
  真机 1080×2400 单张就是 1024 token（宿主按 42px 格计费、单张上限 1024）；拼版在 text 里自报账。
  想省更多：`{region:"dialog"}` 或 `{crop,scale:0.5}` 后再拼——小区域 28% 宽就够看字。
- **区域裁剪**：`phone_shot {region:"dialog"|"bottom"|"top"|"center"}`（比例制，竖横屏通用）或显式 `{x,y,w,h}`；
  短边 <544 会自动放大（宿主按 544×544 地板计费，放大不涨价）。
- **等稳定再断言**：`phone_tap {settle:true, expectText:"掃蕩完成"}` —— 断言前等画面静止（最多 1.6s），
  报告会写 `稳定：⚠️ 画面一直在动（差 48.12）`；**游戏弹窗翻页没停时的失败不算数**，别据此判"点上没有"。
- **a11y 树会复用**：`phone_find` 连查同一屏第二次起，`uiautomator dump`（2.5s）会被跳过 → 实测 8663ms → 4308ms。
  复用的前提是"画面对比差 ≤1.5"，所以时钟/标题这种每帧都变的页面不会骗你；报告里有 `树复用：3s 前读的，画面差 0`。
- **基因**：`uiautomator dump` 2.5s 是真瓶颈，OCR 0.7–0.9s、截图 0.5–1.9s。想快就少 dump、少截图：
  一次 `phone_find` 得到坐标后连点，别每步都重新找。

## 页面身份与入口（2026-12-01 起）

动态界面（游戏活动入口轮播、列表会滑动）先认页再动手，别拿上次的坐标硬点：

- 认页：`phone_page action=learn name="大廳"` 学一次；之后 `action=identify` 问"现在在哪"；`action=goHome name="大廳"` 反复 BACK 直到回到该页。
- 点入口：`phone_enter text="活動關卡" expectText="…"` —— OCR→无障碍→滑动后重试三段兜底，全失败会明说，不会假装点了。
- 等入口出现再点：`phone_wait text="立即前往" thenTap=true`（动态轮播就用这个）。
