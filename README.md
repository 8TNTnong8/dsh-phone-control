# dsh-phone-control

用 [DSH](https://github.com/deepseek-ai) 插件 + adb 操控本机 USB 连接的安卓手机：截图 / OCR / 无障碍树 / 点击 / 滑动 / 输入 / 深链 / 录屏 / 息屏托管 / 拟人化。

> 备份仓库。当前状态、实测数据、已知限制与下一步见 **[REPORT.md](REPORT.md)**。

## 结构

```
plugin/                      dsh-phone 插件本体（19 个工具，无第三方依赖）
  lib/                       模块：adb / device / tools / ocr / png / ui / human / policy / headless
  test/                      14 个自测脚本（node --test 风格，200+ 断言）
  cordis.patch.yml           宿主 patch（insert dsh-phone）
  package.json               name=dsh-phone, dsh.bundle.patch
  README.md                  插件使用说明（安装 / 工具 / 坑）
skills/phone-control/        DSH 技能：坐标口径、锁屏约定、找按钮、断言与等待
docs/ba-plugin-test.md       蔚蓝档案实测记录（插件在真实游戏里的表现与失败面）
```

## 安装（Windows）

```powershell
# 1) 插件放到一个固定目录
Copy-Item -Recurse .\plugin D:\deepseek\project\dsh-phone

# 2) profile 依赖（DSH 的 profile，例如 %USERPROFILE%\.dsh\profiles\desktop）
#    package.json 里加:  "dsh-phone": "link:D:\\deepseek\\project\\dsh-phone"
#    或用 junction:      New-Item -ItemType Junction -Path .\node_modules\dsh-phone -Target D:\deepseek\project\dsh-phone

# 3) cordis.patch.yml 追加 insert（不要重复 insert 已有条目）
#    - insert:
#        - id: dsh-phone
#          name: '@deepseek-ai/dsh-phone'
#          config: {}

# 4) 热重载：改 patch 文件并保持 6–7 秒再还原 → 同进程重载
#    加载戳: %TEMP%\dsh-phone-load.log  应出现 registered 19/19
```

技能放到 `%USERPROFILE%\.dsh\skills\phone-control\SKILL.md`，热生效。

## 前置条件

- Windows + DSH 宿主；Node ≥ 20（插件本身零依赖）
- `adb`（platform-tools），路径写入插件 config `adbPath` 或 PATH
- 手机开启开发者选项 + USB 调试（授权过一次即可）
- 可选：`ffmpeg/ffprobe`（`phone_record` 读时长/帧数用）

## 自测

```powershell
node plugin\test\plugin-wiring.mjs      # 19/19 宿主契约
node plugin\test\frame-logic.mjs        # 15 项
node plugin\test\text-robust.mjs        # 19 项（OCR 归一化/按钮解析/进度解析）
node plugin\test\selftest.mjs --skip-bili   # 真机冒烟（会动设备，慎用）
```

## 状态

- 2026-12-01：三条修复（弹窗按钮找出来 / 断言二值化 + stage / 小字归一化）已落地并通过真机验证。
- 下一步（A 多帧拼图、B 区域裁剪、C 稳定后截图、D 断言延迟、E a11y 缓存）见 REPORT.md §6，**尚未开始**。

## License

Apache-2.0。