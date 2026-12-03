# STILL · 静室

STILL · 静室是一款面向 **Windows x64** 与 **Ubuntu x64** 的独立本地 Hi-Fi 桌面音乐播放器。基于原生 **GStreamer** 播放与离线分析引擎，配合 **Acoustic Gallery 2.0** 界面，在安静克制的唱片库、可视化信号路径与音频实验室之间专注本地无损聆听。

> **当前发布概览**
> - **最新预发布（推荐体验）**：[`installers-1.1.3-preview.2`](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.2) — **STILL 1.1.3（Acoustic Gallery 2.0 + GStreamer 原生 Hi-Fi 引擎 + 真 20Hz 实时频谱）**，提供 Windows x64 与 Ubuntu x64 安装包。
> - **历史稳定版（旧架构）**：[`v1.1.2`](https://github.com/fask999/still-player/releases/tag/v1.1.2) — 对应当前 `main` 分支历史源码基线的旧版 Windows（foobar2000 + Apple Music）发布包。

![STILL 本地唱片库界面](docs/images/library.png)

![STILL 听音与歌词界面](docs/images/listening.png)

> 上方两张预览图拍摄于 Acoustic Gallery 2.0 重做之前，使用自编曲名、歌词和原创示意封面；STILL 不附带任何音乐文件。[查看素材来源](docs/images/README.md)。

## 下载与安装（STILL 1.1.3 预发布）

前往 [STILL 1.1.3 — Acoustic Gallery 2.0 Releases 页面](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.2) 下载对应平台安装包及 `SHA256SUMS.txt` 校验文件：

### Windows x64（Windows 10 / 11）

1. 下载并运行 `STILL-1.1.3-Setup-x64.exe`（默认安装至 `%LOCALAPPDATA%\Programs\STILL`，当前安装程序未进行 Authenticode 签名 / unsigned）。
2. 安装包内置 Electron 45.1.0、私有 GStreamer 1.28.9 运行时、支持精确 PCM 协商的修改版 WASAPI2 插件与 `gstaudiobuffersplit` 频谱切片插件，**无需自行安装 Node.js、GStreamer 或 foobar2000**。
3. 打开 **音频与设置 → 音频 → 本地播放输出**，选择系统共享设备或标有 **WASAPI 独占** 的 USB DAC 端点。
4. 通过顶栏 **+ 导入**（选择文件或文件夹）建立本地曲库。曲库、播放列表、歌词缓存与偏好存于 `%LOCALAPPDATA%\STILL`。

### Ubuntu x64（20.04 / 22.04 / 24.04）

- **DEB 安装包（推荐）**：下载 `still-player_1.1.3_amd64.deb` 并执行：
  ```bash
  sudo apt update
  sudo apt install ./still-player_1.1.3_amd64.deb
  # 建议安装 plugins-bad 与 libav 以启用 20Hz 精确频谱切片与更全解码支持：
  sudo apt install gstreamer1.0-plugins-bad gstreamer1.0-libav
  ```
- **便携归档**：下载 `STILL-1.1.3-Ubuntu-x64.tar.gz`，解压后运行 `./Still-GStreamer/Still`。
- 本地曲库与偏好默认存于 `${XDG_DATA_HOME:-$HOME/.local/share}/STILL`（可通过 `STILL_DATA_DIR` 指定备用目录）；支持系统默认输出与 **ALSA 硬件直通（`hw:`）**。

## 核心功能（1.1.3 — Acoustic Gallery 2.0）

- **Acoustic Gallery 2.0 视觉与交互**：
  - 提供**黑曜石画廊 (`obsidian`)**、**暖石墨工作台 (`warm-studio`)**、**宣纸画廊 (`paper-light`)** 三套主题，默认遵循封面真实原色。
  - 极简无序号曲目列表、底栏歌名右侧实时歌词（点击直达听音室歌词页）、`Ctrl+K` 全局命令面板，以及横屏与竖屏深度自适应布局。
  - 非阻塞右侧抽屉整合**插播队列**、仿 Roon **5 节点音频信号路径**（源音频 → 解码 → 应用 DSP → 数字音量与抖动 → 硬件端点）与**曲目技术规格检视器**。
- **原生 GStreamer Hi-Fi 播放与直通输出**：
  - 支持主流无损/有损音频格式、外置 `.cue` 与 FLAC 内嵌二进制 `CUESHEET` 分轨，以及相邻同源 CUE 和格式匹配 FLAC/WAV 的连续无缝播放。
  - Windows 支持 **WASAPI2 独占输出**（保留原采样率、有效位深与声道布局），Ubuntu 支持 **ALSA `hw:` 硬件直通**；100% 音量绕过数字衰减。
  - 支持按设备与源采样率保存固定 SRC 规则（F64 / GStreamer quality 10）、按曲目或专辑 BS.1770 响度与真峰保护，以及 Windows 已核验端点的 **DSD（DoP / 原生 ASIO）**。
- **一级全屏音频实验室（Hi-Fi Lab）**：
  - 离线 WAV / FLAC 单曲与专辑测量：BS.1770 响度（LUFS）、True Peak（dBTP）、Sample Peak（dBFS）、峰均比、削波检测与对数频段能量分布图。
  - A/B 样本逐帧对比与偏移检测；在支持有效位策略与提交读回的 Windows WASAPI 独占输出上提供 **ABX 双盲测试台**（支持 `1 / 2 / 3 / A / B / P` 快捷键）。
- **真 20Hz 实时频谱与沉浸听音室**：
  - 独立分析分支以 4096 点周期 Hann 窗与 48 个对数频带按 **20 次/秒（50ms）** 稳定采样，配合沉浸听音室“声学舞台”平滑可视化。
  - 支持内嵌歌词、本地导入、在线检索、译文显示与逐曲时间微调；支持封面缓存、窗口位置记忆、防休眠、定时停止与系统媒体键。

## 音频输出与测量边界说明

- **信号路径读回**：信号路径页分别展示解码 PCM、应用级处理（SRC / 响度）、数字音量/TPDF 抖动及驱动打开时的端点格式（WASAPI2 独占或 ALSA 硬件参数）。系统共享混音后的实际格式以及 DAC 硬件锁相/模拟端表现需以独立测量为准。
- **代码审查与下一版安装包进度**：`installers-1.1.3-preview.2` 已通过 202 项随包自动化测试、无头浏览器 8 种横/竖屏视口审计及全量安装介质校验。近期针对 Windows 安装版的专项代码审查发现 7 项缺陷（ABX 零作答展示、插播队列过期删除令牌、外部文件 ABX 采样率换算、逐帧对比默认 ABX 选段上限、窗口拖放导入、不兼容样本对比展示、降低数字音量后 Bit-Perfect 指示灯误亮），上述 7 项均已在本地源码完成修复并新增 13 项回归测试（全量递归测试 `215/233` 通过、`0` 失败、`18` 项外置语料/隔离夹具跳过），将于下一版安装包发布中合入。

## 源码分支与开发说明

当前仓库 `main` 分支源码树仍停留在 `v1.1.2` 基线（含旧版 Windows foobar2000 集成文档与脚手架），`1.1.3` GStreamer 预览包对应的精确提交与上游源归档请参见 [`installers-1.1.3-preview.1`](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.1)。

在 `main` 分支干净检出中进行源码检查需要 Node.js 24 或更新版本以及 npm：

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run lint
npm test
npm run build
```

- 桌面运行与集成文档：[开发文档](docs/build-and-integration.md) · [安装版说明](docs/public-installer.md) · [测试说明](docs/testing.md) · [用户指南（v1.1.2）](docs/public-user-guide.md)
- 历史稳定版 `v1.1.2`（Windows + foobar2000 + Apple Music）说明与下载见 [`v1.1.2` Releases 页面](https://github.com/fask999/still-player/releases/tag/v1.1.2)。

## 第三方组件与许可

- **STILL 1.1.3（GStreamer 预发布包）** 使用 Electron 45.1.0、GStreamer 1.28.9（含修改版 LGPL WASAPI2 插件，对应上游源归档与构建说明位于 [`installers-1.1.3-preview.1`](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.1) 及安装目录 `resources/gstreamer/win32-x64/share`）、`music-metadata`、NSIS 等第三方组件，安装目录内完整保留 `LICENSE`、`LICENSES.chromium.html` 与 `THIRD-PARTY-NOTICES.txt`。
- **STILL 1.1.2 及更早版本** 涉及的 foobar2000、Beefweb、7-Zip、WebView2 等第三方组件许可见 [第三方公告](THIRD_PARTY_NOTICES.md)。STILL 并非 foobar2000 或 GStreamer 官方产品，亦未获得其作者背书。
- 本仓库当前未声明适用于整个项目的开源许可证，请勿据此假定其他授权。

使用问题、缺陷报告与建议请提交至 [GitHub Issues](https://github.com/fask999/still-player/issues)。
