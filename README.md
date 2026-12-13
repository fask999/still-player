# STILL · 静室

STILL · 静室是一款面向 **Windows x64** 与 **Ubuntu x64** 的独立本地 Hi-Fi 桌面音乐播放器。基于原生 **GStreamer** 播放与离线分析引擎，配合 **Acoustic Gallery 2.0** 界面，在安静克制的唱片库、可视化信号路径与音频实验室之间专注本地无损聆听。

> **当前发布概览**
> - **当前源码：1.2.0**。本次更新拆分 GStreamer 协议与 ABX 预览模块，移除已退役的旧 foobar2000 播放后端及相关授权模块，并将播放协调与主进程收敛为纯本地 GStreamer 生命周期。此版本仅更新源码，不替换下列安装包。
> - **最新预发布（推荐体验）**：[`installers-1.1.3-preview.3`](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.3) — **STILL 1.1.3（Acoustic Gallery 2.0 + GStreamer 原生 Hi-Fi 引擎 + 真 20Hz 实时频谱）**，提供 Windows x64 与 Ubuntu x64 安装包。
> - **历史稳定版（旧架构）**：[`v1.1.2`](https://github.com/fask999/still-player/releases/tag/v1.1.2) — 旧版 Windows（foobar2000 + Apple Music）发布包。

![STILL 本地唱片库界面](docs/images/library.png)

![STILL 听音与歌词界面](docs/images/listening.png)

> 上方两张预览图拍摄于 Acoustic Gallery 2.0 重做之前，使用自编曲名、歌词和原创示意封面；STILL 不附带任何音乐文件。[查看素材来源](docs/images/README.md)。

## 下载与安装（STILL 1.1.3 预发布）

前往 [STILL 1.1.3 — Acoustic Gallery 2.0 Releases 页面](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.3) 下载对应平台安装包及 `SHA256SUMS.txt` 校验文件：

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

## 源码与开发

本分支保存 STILL 1.2.0 源码。本次源码更新精简了播放架构：拆分 GStreamer 协议、ABX 预览与曲目格式模块，移除已退役的旧 foobar2000 后端及相关授权模块，`playback-coordinator.js` 与 `main.js` 收敛为纯本地播放协调与生命周期，现有音质与界面行为保持不变，也不替换 1.1.3 预发布安装包。1.1.3 预发布安装包对应的源码见 [`244f7c06b1b38986c4ba5b5a534137d6837337e4`](https://github.com/fask999/still-player/commit/244f7c06b1b38986c4ba5b5a534137d6837337e4)。

现有安装包的下载、校验值和源码出处以各自发布页为准。此分支的变更记录见 [CHANGELOG.md](CHANGELOG.md)。

从仓库根目录执行检查。需要 Node.js 24 或更新版本。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run lint
npm run build
```

`npm run build` 校验版本、入口依赖、渲染资源、安装清单及清单关联的原生组件摘要，不生成安装包。干净检出时，须额外提供音频运行时、离线语料或原生夹具的测试会标记为跳过。1.1.3 预览安装包的验证见 [安装包验证记录](https://github.com/fask999/still-player/actions/runs/47598386139)。

遇到不支持的版本或损坏的文件时，曲库或歌词状态会进入只读模式，不再自动清空重建。请先退出应用并备份原文件，再使用兼容版本或从可靠备份恢复。只有明确需要清空活动曲库时才使用 `--reset-library`，该选项会先备份并校验原库，不会重置歌词。

原生编译与 Linux 打包步骤见 [GStreamer 本地播放指南](docs/gstreamer-playback.md)。

## 第三方组件与许可

- **STILL 1.1.3（GStreamer 预发布包）** 使用 Electron 45.1.0、GStreamer 1.28.9（含修改版 LGPL WASAPI2 插件，对应上游源归档与构建说明位于 [`installers-1.1.3-preview.1`](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.1) 及安装目录 `resources/gstreamer/win32-x64/share`）、`music-metadata`、NSIS 等第三方组件，安装目录内完整保留 `LICENSE`、`LICENSES.chromium.html` 与 `THIRD-PARTY-NOTICES.txt`。
- **STILL 1.1.2 及更早版本** 涉及的 foobar2000、Beefweb、7-Zip、WebView2 等第三方组件许可见 [第三方公告](THIRD_PARTY_NOTICES.md)。STILL 并非 foobar2000 或 GStreamer 官方产品，亦未获得其作者背书。
- 本仓库当前未声明适用于整个项目的开源许可证，请勿据此假定其他授权。

使用问题、缺陷报告与建议请提交至 [GitHub Issues](https://github.com/fask999/still-player/issues)。
