<div align="center">

# STILL · 静室

### 面向 Windows 与 Ubuntu 的独立本地 Hi-Fi 桌面音乐播放器

![Version](https://img.shields.io/badge/version-1.7.0%20candidate-blue.svg)
![Electron](https://img.shields.io/badge/Electron-45.1.0-47848F.svg?logo=electron&logoColor=white)
![Node](https://img.shields.io/badge/Node-%3E%3D24-339933.svg?logo=nodedotjs&logoColor=white)
![GStreamer](https://img.shields.io/badge/GStreamer-1.28.9-FF6600.svg)
![Platform](https://img.shields.io/badge/Windows%20x64%20%7C%20Ubuntu%20x64-supported-success.svg)

原生 **GStreamer** 播放与离线分析引擎 × **Acoustic Gallery 2.0** 界面：
安静克制的唱片库、可视化的信号路径与一间完整的音频实验室，专注本地无损聆听。

</div>

---

## 🖼️ 界面预览

<p align="center">
  <img src="docs/images/library.png" alt="STILL 本地唱片库界面" width="800"/></br>
  <img src="docs/images/listening.png" alt="STILL 听音与歌词界面" width="800"/></br>
  <span>唱片库与听音/歌词界面（仓库 docs/images 自带截图，拍摄于 Acoustic Gallery 2.0 重做之前，使用自编曲名、歌词与原创示意封面；STILL 不附带任何音乐文件。<a href="docs/images/README.md">素材来源</a>）</span>
</p>

> **当前发布概览**
> - **当前源码为 1.7.0 候选版（Reprise · 复听）**，由四主控三轮对抗研讨定案并在实现后完成四主控对抗式代码评审闭环。在严格保持零原生 `native/gstreamer/*.{c,h}` 盲改、IPC 硬预算（`preload 94 / union 98 / smoke 23 / recovery 25 / events 7`，仅新增 `journal:mark`、`journal:replay` 并放开恢复态 `journal:export`）、核心持久化库零升版（`library.json` v3 / `analysis.sqlite` v2 / `journal.sqlite` `user_version=1` / `resume-bookmark.json` v2 / PEQ v1）与零新增运行时依赖的前提下，新增与加固：
>   - **听音手帐时间锚点与受控复听**：打点（`journal:mark`，含 `playhead` / `lyric` / `pcm-event`）与保存分离、原子 `markRef` 预留防双消费、`journal_anchor_v1` 扩展表建表前自动 `VACUUM INTO` 一致性备份、复听（`journal:replay`）绑定 `playbackOccurrence` 且绝不暗改 DAC/PEQ/SRC/音量、恢复态只读导出放开、SQL 层关键词与发行版本过滤；曲库重定位联动迁移手动歌词绑定与偏移（冲突保原件）。
>   - **播放安全与诚实底盘**：修复独占输出 `mayOwnOutput` 回收、关机排空 `setEndLatch`/`abLoop`、定时停止取消与 EOS 释放解耦、全局统一三态 Bit-Perfect 裁决（`signal-verdict.js` 严格核验 `validFrames` 与 DSD 实提交，并接入诊断快照）、多成员整碟 `filtered-pcm-v2` 规范哈希缓存写回、只读连续性预检 `peekContinuityState()` 零书签副作用与 `evidenceRevision` / `processingDigest` 校验。
>   - **测量透明性、批量队列与 Hi-Fi Lab 精度校准**：`analysis.sqlite` 严格区分存储不可用/只读与零测量、版本横评排除过期历史并公开指标分母、`hifi-batch` 互斥（`ERR_BATCH_BUSY`）/ 整碟分析 / 未测优先 / 2000 成员硬上限 / 跨重启非自动续跑计划 sidecar；`pcm-event-detector` 硬削波保底桶、`comparison-selection` `padX` 与重叠帧区校准、`peq-math.js` 接入与 0.45×fs 截断/全局旁路开关、`hifi:analyze` 同率离线 `simulateDsp`（原生第六字段协议对齐、绝不入库或污染 `filteredCache`）、ABX 诊断错误码透传与结案脱敏电平摘要。
>   - **Acoustic Gallery 2.0 极简净化与桌面校准**：封面角标移出封面的元数据行（零遮挡，保持 `DSD > Hi-Res > CUE` 单徽章）、保留 `#queueButton`、空查询命令全显、信号抽屉位置刷新保 DOM 与 `CSS.escape` 焦点恢复、统一返回栈与 Lab 键盘隔离、`acoustic-stage` 浅色主题与减少动态适配、前后端全局快捷键白名单完全对齐并避免非快捷键变更重注册。
>   详见[更新日志](CHANGELOG.md)与[v1.7 蓝图](docs/v1.7-design-blueprint.md)；真机 USB DAC 独占与原生重编保持 `hardwareVerified: false`，待对应硬件/编译环境独立验收。
> - **历史候选版**：`v1.6.0`（Continuum · 连奏）— 新增 `player:recoverPaused` 暂停恢复闭环、检查点 2 MiB 预算、1–10 段 PEQ 编辑器、双发行版本母带横评、源 PCM 客观异常时间定位与对齐差异时间线。详见[v1.6 蓝图](docs/v1.6-design-blueprint.md)与[原生里程碑 RFC](docs/v1.6-native-milestone-rfc.md)。
> - **历史候选版**：`v1.5.0` — 新增 CD 预加重只读检测与去加重播放、波形脊线进度条、独立 `journal.sqlite` 听音日记、共享 F64 滤波内核、`peakGuard` 与暂停即释放独占输出。
> - **历史预发布**：`installers-1.1.3-preview.3` — STILL 1.1.3（Acoustic Gallery 2.0 + GStreamer 原生 Hi-Fi 引擎 + 真 20Hz 实时频谱），提供 Windows x64 与 Ubuntu x64 安装包。
> - **历史稳定版（旧架构）**：`v1.1.2` — 旧版 Windows（foobar2000 + Apple Music）发布包。

## ✨ 核心功能

- **Acoustic Gallery 2.0 视觉与交互**
  - 三套主题：黑曜石画廊（`obsidian`）、暖石墨工作台（`warm-studio`）、宣纸画廊（`paper-light`），默认遵循封面真实原色；
  - 极简无序号曲目列表、底栏歌名右侧实时歌词（点击直达听音室歌词页）、`Ctrl+K` 全局命令面板，横屏与竖屏深度自适应布局；
  - 非阻塞右侧抽屉整合**插播队列**、仿 Roon **5 节点音频信号路径**（源音频 → 解码 → 应用 DSP → 数字音量与抖动 → 硬件端点）与**曲目技术规格检视器**。
- **原生 GStreamer Hi-Fi 播放与直通输出**
  - 支持主流无损/有损音频格式、外置 `.cue` 与 FLAC 内嵌二进制 `CUESHEET` 分轨，以及相邻同源 CUE 和格式匹配 FLAC/WAV 的连续无缝播放；
  - Windows **WASAPI2 独占输出**（保留原采样率、有效位深与声道布局），Ubuntu **ALSA `hw:` 硬件直通**；100% 音量绕过数字衰减；
  - 按设备与源采样率保存固定 SRC 规则（F64 / GStreamer quality 10）、按曲目或专辑 BS.1770 响度与真峰保护、Windows 已核验端点的 **DSD（DoP / 原生 ASIO）**。
- **一级全屏音频实验室（Hi-Fi Lab）**
  - 离线 WAV / FLAC 单曲与专辑测量：BS.1770 响度（LUFS）、True Peak（dBTP）、Sample Peak（dBFS）、峰均比、削波检测与对数频段能量分布图；
  - A/B 样本逐帧对比与偏移检测；在支持的 Windows WASAPI 独占输出上提供 **ABX 双盲测试台**（`1 / 2 / 3 / A / B / P` 快捷键）。
- **真 20Hz 实时频谱与沉浸听音室**
  - 独立分析分支以 4096 点周期 Hann 窗与 48 个对数频带按 **20 次/秒（50ms）** 稳定采样，配合听音室"声学舞台"平滑可视化；
  - 内嵌歌词、本地导入、在线检索、译文显示与逐曲时间微调；封面缓存、窗口位置记忆、防休眠、定时停止与系统媒体键。

## 🏗️ 架构示意

```mermaid
flowchart LR
    subgraph R["渲染层 src/renderer（Acoustic Gallery 2.0）"]
        UI["唱片库 · 听音室 · Hi-Fi Lab<br/>频谱声学舞台 · 命令面板"]
    end
    subgraph M["主进程 src/main"]
        LIB["曲库 / 播放列表 / 歌词服务"]
        COORD["播放协调与边界管理"]
        ANA["离线分析（Hi-Fi Lab 测量）"]
    end
    subgraph N["原生层 native/ + GStreamer 运行时"]
        GST["GStreamer 播放管线"]
        SPEC["频谱切片插件<br/>gstaudiobuffersplit"]
    end
    UI <-->|"IPC（preload 桥接）"| LIB
    UI <--> COORD
    COORD --> GST
    ANA --> GST
    GST --> SPEC
    GST --> OUT["WASAPI2 独占（Windows）<br/>ALSA hw: 直通（Ubuntu）"]
```

信号路径页分别展示解码 PCM、应用级处理（SRC / 响度）、数字音量/TPDF 抖动及驱动打开时的端点格式；系统共享混音后的实际格式与 DAC 模拟端表现需以独立测量为准。

## 📥 下载与安装

以下 Windows 安装说明对应 1.3.0 正式版，校验文件为 `SHA256SUMS-1.3.0.txt`。请在 [Releases](https://github.com/fask999/still-player/releases) 核对版本和附件。下方 Ubuntu 安装说明对应 [1.1.3 预发布版](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.3)。

试用 1.5.0 前请退出播放器并备份数据目录。首次可写启动会迁移曲库、分析数据库并按需创建独立听音日记库 `journal.sqlite`。需要回退时请恢复旧版数据副本，避免用旧程序写入升级后的数据。

### Windows x64（Windows 10 / 11）

1. 下载并运行 `STILL-1.3.0-Setup-x64.exe`（默认安装至 `%LOCALAPPDATA%\Programs\STILL`；当前安装程序未进行 Authenticode 签名）。
2. 安装包内置 Electron 45.1.0、私有 GStreamer 1.28.9 运行时、支持精确 PCM 协商的修改版 WASAPI2 插件与 `gstaudiobuffersplit` 频谱切片插件，**无需自行安装 Node.js、GStreamer 或 foobar2000**。
3. 打开 **音频与设置 → 音频 → 本地播放输出**，选择系统共享设备或标有 **WASAPI 独占** 的 USB DAC 端点。
4. 通过顶栏 **+ 导入**（选择文件或文件夹）建立本地曲库。曲库、播放列表、歌词缓存与偏好存于 `%LOCALAPPDATA%\STILL`。

### Ubuntu x64（20.04 / 22.04 / 24.04）

```bash
# DEB 安装包（推荐）
sudo apt update
sudo apt install ./still-player_1.1.3_amd64.deb
# 建议安装 plugins-bad 与 libav，启用 20Hz 精确频谱切片与更全解码支持：
sudo apt install gstreamer1.0-plugins-bad gstreamer1.0-libav
```

或使用便携归档 `STILL-1.1.3-Ubuntu-x64.tar.gz`，解压后运行 `./Still-GStreamer/Still`。
本地曲库与偏好默认存于 `${XDG_DATA_HOME:-$HOME/.local/share}/STILL`（可用 `STILL_DATA_DIR` 指定）；支持系统默认输出与 **ALSA 硬件直通（`hw:`）**。

## 🛠️ 源码与开发

本分支保存 STILL 1.5.0 候选版源码。1.1.3 预发布安装包对应的源码见 [`244f7c06b1b38986c4ba5b5a534137d6837337e4`](https://github.com/fask999/still-player/commit/244f7c06b1b38986c4ba5b5a534137d6837337e4)。

需要 Node.js 24 或更新版本，在仓库根目录执行：

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run lint
npm run build
```

- `npm run build` 校验版本、入口依赖、渲染资源、安装清单及清单关联的原生组件摘要，不生成安装包；
- 干净检出时，须额外提供音频运行时、离线语料或原生夹具的测试会标记为跳过；
- 原生编译与 Linux 打包步骤见 [GStreamer 本地播放指南](docs/gstreamer-playback.md)。
- Windows x64 安装包的构建、只读演练和正式发布见 [GitHub Actions 发布指南](docs/public-release-ci.md)。

> 数据安全：遇到不支持的版本或损坏的文件时，曲库或歌词状态会进入只读模式，不再自动清空重建。请先退出应用并备份原文件再处理。只有明确需要清空活动曲库时才使用 `--reset-library`（会先备份并校验原库，不重置歌词）。

## 📁 目录结构

```text
still-player/
├── src/
│   ├── main/           # Electron 主进程：曲库、播放协调、GStreamer 桥接、
│   │                   # 离线分析（Hi-Fi Lab）、歌词、桌面集成、IPC 处理
│   └── renderer/       # 渲染层：唱片库、听音室、Hi-Fi Lab、频谱舞台、命令面板
├── native/             # 原生组件（gstreamer、desktop-media、cue-read-lease 等）
├── docs/               # 架构契约、播放/频谱/曲库等专题文档与界面截图
├── installer/          # 安装包相关
├── manifests/          # 运行时与组件清单
├── scripts/            # 构建、GStreamer 运行时构建与打包脚本
├── tests/              # node --test 测试
├── CHANGELOG.md        # 更新日志
└── THIRD_PARTY_NOTICES.md
```

## 📄 第三方组件与许可

- **STILL 1.1.3（GStreamer 预发布包）** 使用 Electron 45.1.0、GStreamer 1.28.9（含修改版 LGPL WASAPI2 插件）、`music-metadata`、NSIS 等第三方组件，安装目录内完整保留 `LICENSE`、`LICENSES.chromium.html` 与 `THIRD-PARTY-NOTICES.txt`。
- **STILL 1.1.2 及更早版本** 涉及的 foobar2000、Beefweb、7-Zip、WebView2 等第三方组件许可见 [第三方公告](THIRD_PARTY_NOTICES.md)。STILL 并非 foobar2000 或 GStreamer 官方产品，亦未获得其作者背书。
- 本仓库当前未声明适用于整个项目的开源许可证，请勿据此假定其他授权。

使用问题、缺陷报告与建议请提交至 [GitHub Issues](https://github.com/fask999/still-player/issues)。
