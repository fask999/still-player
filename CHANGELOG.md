# 更新日志（CHANGELOG）

## [1.7.0] 候选版（Reprise · 复听）

### 播放安全、信号诚实底盘与连续性预检 2.0
- 修复 `playback-coordinator` 独占输出 `mayOwnOutput` 释放后未回收导致的旧异步释放穿透风险；将 `setEndLatch` 与 `abLoop` 纳入关机排空操作集；修复 `timedStop` 与 `sleep-timer` / `end-latch` 的竞争条件，确保按代际共享单次释放证据。
- 新增全局统一三态 Bit-Perfect 裁决器（`src/main/signal-verdict.js`：`verified` / `modified` / `unknown`，强制核验 `submission` 单位增益正证据，明确 `hardwareMeasured: false`），统一 `gstreamer` 快照、`journal-store` 回放快照与信号路径抽屉口径。
- 强化 `gstreamer.js` 多成员 `filtered-pcm-v2` 整碟缓存逐成员重算 `requestKey` 写回；修复 `cpStartNs` 浮点舍入为 `BigInt` 精确整数换算；将 `abLoop('set')` 的 `boundary.reset()` 移至原生确认之后；在 `peqSave` / `deemphasisPolicy` 变更时清理失效续播计划；新增只读 `peekContinuityState()`，彻底消除连续性预检（`library:continuityPreview`）写续听书签的副作用，并引入跨接口 `evidenceRevision`（`src/main/evidence-revision.js`）。

### 听音手帐时间锚点、受控复听与曲库迁移联动
- 新增听音手帐时间锚点与受控复听闭环（新增 `journal:mark` / `journal:replay` 2 条调用通道；`journal.sqlite` 维持 `user_version=1`，首次创建可选 STRICT 扩展表 `journal_anchor_v1` 前自动执行 `VACUUM INTO` 一致性备份）。打点与保存分离，复听严格核验 `assetId` / `identityHash` / `rangeHash` 并不自动改动 DAC、PEQ、SRC 或音量；跨率或缺检查点沿用既有 `PCM_SEEK_REOPEN_REQUIRED` 恢复链。
- 放开只读恢复态手帐显式导出（恢复态白名单增至 25 条，smoke 保持 23 条并禁止导出），新增 SQL 层 `query` 关键词与 `editionHint` 过滤，修复 Markdown 导出转义误伤负小数与时间戳。
- 曲库目录重定位（`library:relocateApply`）自动迁移已重定位曲目的手动歌词绑定与时间偏移（`lyrics.migrateRelocatedTracks`），保持外部返回契约不变。

### 测量诚实性、批量分析队列与 Hi-Fi Lab 精度校准
- 彻底区分 `analysis.sqlite` 的存储不可用 / 只读与“零测量”（`storageStatus: 'ready' | 'read-only' | 'unavailable'` + `unavailableReason`），引入统一测量有效性判定（`src/main/measurement-validity.js`）；双发行版本横评严格排除历史/过期测量，并公开各指标覆盖率分母（`truePeakCoverage` / `clippingCoverage` / `drCoverage`）与分页参数。
- 增强后台批量分析队列（`hifi-batch`）：单任务互斥（`ERR_BATCH_BUSY` + 显式替换确认）、单调修订号、`granularity: 'tracks' | 'editions'` 整碟分析计数分离、未测优先调度，以及有界计划 sidecar（`analysis-batch-receipt.json`，重启后绝不自动续跑，需用户显式确认并以 SQLite 历史为准）。
- 修复 `pcm-event-detector` 满幅硬削波被插值超峰挤出统计的问题（为 `full-scale-run` / `over-full-scale` 保留保底配额）；修复 Hi-Fi Lab 对比时间线点击 `padX` 偏移与重叠帧区计算（`src/renderer/comparison-selection.js`）；非滤波扫描跳过无意义的 `kadaneBound()`；正式接入 `peq-math.js`（标注 `> 0.45×fs` 超带点并提供多采样率兼容摘要）、支持 PEQ 全局旁路与 AutoEQ `#`/`;` 注释及失败保留 `previewToken`；新增 `hifi:analyze` 同率离线 `simulateDsp` 仿真（严禁写入原曲 SQLite）；ABX 仅在结案后透出脱敏电平摘要（`trimDb`）并透传白名单诊断错误码；N6 离线滤波 ABX 维持冻结。

### Acoustic Gallery 2.0 极简净化与桌面校准
- 将专辑封面格式徽章移至封面下方 `.tile-caption` 元数据行（消除封面不透明黑底遮挡，保持 `DSD > Hi-Res > CUE` 单徽章顺序），保留 `#queueButton` 无障碍入口；命令面板空查询展示全部命令；信号路径抽屉在仅播放位置变化时不再销毁重建 DOM；统一鼠标侧键 / `Escape` 返回栈并隔离 Hi-Fi Lab 键盘事件防止 `Space`/`Arrow` 穿透主播放器；`acoustic-stage` 适配 `paper-light` 浅色主题与 `reducedMotion`。
- 对齐前后端全局快捷键白名单（支持 11 个标点键与 `F13–F24`，同步拒收 Windows 保留组合键）；`desktop-integration` 在非快捷键设置变更时不再反复注销/重注册全局快捷键。

### 工程纪律与验收边界
- 严守 IPC 终局硬预算（`preload 94 / union 98 / smoke 23 / recovery 25 / events 7`）、0 原生 `native/gstreamer/*.{c,h}` 改动、0 新增第三方 npm 运行时依赖、0 核心存储格式升版。新增 `scripts/v17-cli-acceptance.mjs` 纯 CLI 验收脚本；真机 USB DAC 独占、原生编译与物理硬件链路仍保持 `hardwareVerified: false`。

## [1.6.0] 候选版（Continuum · 连奏）

### 播放恢复、信号路径与 PEQ
- 新增跨采样率/缺检查点滤波暂停恢复闭环（`player:recoverPaused`）：保留默认 `resume()` 抛 `PCM_SEEK_REOPEN_REQUIRED` 与 `pausedHold` 释放不变量，附带结构化 `recoveryOptions`，支持显式四选一受控恢复（曲首重播 / 本次同率重验续播 / 本次旁路去加重与 PEQ 继续 / 保持暂停）及失败回滚。
- 新增检查点动态步长与 2 MiB 缓存预算规划（`src/main/filter-checkpoint-budget.js`），避免长曲高段数滤波静默丢失检查点，显式记录 `checkpointsDroppedReason`，并将同率缺失检查点重扫移出串行 `write()` 写车道。
- 升级 PEQ 设置为完整 1–10 段行内编辑器（支持新建预设、增删改 `PK/LS/HS` 与 `preampDb [-24, 0]`、曲线预览对齐 `0.45×fs` 实际限制、RBJ Q 参考系数回归验证与斜率语法明示错误、`applyNow` 显式安全重开）。
- 统一四层诚实信号路径语义（Configured / Planned / Processed / Submitted，显式标注 `hardwareMeasured: false`），修复冻结计划 `gainApplied` 在单位增益 `gain === 1.0` 下的协议误判，修正无损容器与可扫描 WAV/FLAC 格式能力矩阵，并新增 32 条有界内存边界健康观测环与 `supportsPcmProcessing(output)` 能力函数收敛。

### 作品连续聆听、CUE 与后台分析
- 为外置 `.cue` 与内嵌文本 CUE 保留原始 CD 帧号，在源率已知且 `(rate × frame) % 75 === 0` 并经 BigInt 复核一致时精确派生 `sampleRange`。
- 新增作品播放单元（`src/main/listening-unit.js`）、`playback-boundary.js` `'work'` 播完即停模式、以及向后兼容 v1 的 v2 续听书签可选 `listeningContext`（≤100 成员 / ≤96 KiB）与文本 CUE 旧 `rangeHash` 严格双哈希自愈。
- 新增共享唱片连续性只读预检（`src/main/continuity-planner.js` / `library:continuityPreview`）与真实 pinned WAV/FLAC 连续 SRC 峰值证据解析器（生产默认 `STILL_CONTINUOUS_SRC_CUE=0` 门控关闭）。
- 新增独占让路低优先级后台分析队列（`src/main/hifi-batch.js` / `hifi:batchStart`、`hifi:batchState`、`hifi:batchCancel`），成色筛查新增 `clipping-risk`、`pre-emphasis` 与 `dr` 排序，并在曲目检视器新增只读 ReplayGain 2.0 / R128 标签参考展示（绝不写标签、绝不接入播放增益或 `peakGuard`）。

### 音频实验室扩展、版本对照与听音闭环（四主控二次研讨增补）
- 新增双发行版本母带横评（`src/main/edition-comparison.js`，复用 `library:quality` `scope: 'edition-comparison'`）：严格按唯一碟号/曲号配对、诚实呈现测量覆盖率与整碟响度（绝不做逐轨 LUFS 算术平均），修复专辑分析 `clippedSamples` 跨轨污染与成色排序前端接线。
- 新增源 PCM 客观异常时间定位（`src/main/pcm-event-detector.js`，`hifi:analyze` 可选 `includeEvents`）：严格限定未重采样/未滤波源 PCM，精确记录连续满幅段、浮点超满幅与 8x 采样间超峰坐标（`0 <= k8 < 8N` 排除 EOS 补零，上限 128 项），支持受控跳至前 2 秒复查。
- 增强 `hifi:compare`：对已对齐重叠区间输出有界 `diffTimeline`（≤2048 桶，点击仅预填 ABX 候选区、不绕过独立预检），并接入 `reportJob()` 支持经既有 `hifi:exportReport` 安全导出脱敏对比 Markdown/JSON 报告。
- 补齐 v1.6 全链路闭环：四层 `signalEvidence`、32 条 `boundaryHealth`（按 `openedOccurrence` 与 `sampleSeq` 隔离防伪差值）与 `checkpointBudgetReason` 接入信号路径抽屉折叠区；进度条/键盘/歌词 `seek`、媒体键与托盘统一收束至暂停恢复确认框，活动态跨率滤波 `seek` 先建立释放态 `pausedHold`；修复 `hifi-batch` 独占首次排队、计数守恒、`awaitPersistence` SQLite 回执、`!historical` 与 `.cue` 物理源解析并接入前端进度与取消；补齐 CUE 整轨只读 RG 继承（按 FILE 隔离、重开持久化）与 `INDEX 00` 预间隙只读可见；补齐作品权威顺序、代际绑定 `endLatch`、命令面板作品/批量入口、PEQ 双曲线叠加对比、歌词行记入手帐草稿及手帐 Markdown 导出回放快照。

### 工程纪律与原生冻结
- 本版严守零 `native/gstreamer/*.{c,h}` 改动与零新增第三方 npm 运行时依赖；全部原生引擎扩展冻结归档至 [docs/v1.6-native-milestone-rfc.md](docs/v1.6-native-milestone-rfc.md)。新增纯 CLI 策略与适配器验收脚本 `scripts/v16-cli-acceptance.mjs`；真机 USB DAC 独占与原生重编仍待对应硬件/编译环境独立验收。

## [1.5.0] 候选版

### 曲库与听音室
- 新增 CD 预加重只读检测（CUE `FLAGS PRE`、FLAC 内嵌 `CUESHEET` 与白名单标签）与逐曲确认标记，未确认前不改变音频。
- 新增听音室高密度波形脊线进度条（按源采样率聚合，有界缓存，DSD 不生成虚假波形）。
- 新增独立 `journal.sqlite` 听音日记，支持与曲目/发行版本关联、搬家重联联动及脱敏安全导出。

### 独占播放与滤波
- 新增共享 F64 滤波内核、Plan v2、`filtered-pcm-v2` 校验封口、独立 8x 真峰保护与稀疏定位检查点。
- Windows WASAPI 独占、ALSA `hw:` 硬件直通与 DSD 在暂停、停止与退出时立即释放硬件设备，恢复播放时按暂停位置重新打开。
- 支持已确认去加重播放（默认仅识别 `detect-only`，确认并开启 `confirmed-apply` 后才对 44.1 kHz 双声道无损 PCM 的具体 WASAPI 独占端点启用）、先去加重后 q10 SRC `44.1→96 kHz`、混合专辑统一响度增益、未验证组合单次选择，以及按设备绑定的条件 PEQ（`PK`/`LS`/`HS`）与 AutoEQ 安全导入。

### 兼容与回退
- 可分别设置 `STILL_DEEMPHASIS=0`、`STILL_PEQ=0` 独立停用去加重或 PEQ 滤波。
- 升级前请先退出播放器并备份数据目录；真机 USB DAC 独占与滤波听音仍待硬件实机验收。

## [1.4.0] 候选版

### 曲库和续听
- 移动音乐目录后可预览重联结果。只有来源和分轨都能核实时才会自动恢复关联。目录值守默认关闭，开启后会等文件写入稳定再扫描。
- 支持手动调整发行版本分组、按作品浏览连续乐章。恢复续听书签前会核对曲目身份与位置，启动时不自动播放。
- 曲库升级到 v3，分析数据库升级到 SQLite v2。试用前请先退出并备份数据目录。需要回退时，请配合升级前的备份使用旧版。

### 音频实验室
- 新增 DR 评分、峰值响度比（PLR）与短时傅里叶变换时频图。可将测量结果导出为 Markdown 或 JSON。
- ABX 盲听可补偿样本起点偏移。裁剪到共同区间后会复核帧数、响度和真峰值。静音或重复波形无法唯一对齐时会提示重新选区。

### 播放
- 信号路径显示响度数据来自实时测量还是已验证缓存。缓存校验失败时重新测量。
- 同源相邻 CUE 分轨在处理参数、输出路线和跨界峰值均通过检查时，可保留 DSP 处理连续播放。
- 听音室支持用 `[` 标记 A 点、`]` 设置 B 点并循环、`\` 清除。也可以右键或长按进度条操作。循环期间暂停更新线性续听位置。
- Windows 独占模式下的长时间循环、快速切换和设备热拔插仍待实机验收。可分别设置 `STILL_DSP_GAPLESS=0` 或 `STILL_AB_LOOP=0` 停用对应功能。

## [1.3.0] - 2026-12-18

### 曲库与界面
- 精简曲库和播放界面的常驻控件，修复听音室顶栏提示被其他图层遮挡的问题。
- 用统一的发行版本键（Edition）区分同名专辑，结合目录、多碟结构、CUE 与发行标识分组。在专辑详情中用一行展示发行鉴别信息。
- 通过本地 SQLite 保存分析结果。成色筛查可按发行版本或曲目查找缺封面、低分辨率封面和缺年份的条目，也可按已有响度、真峰值排序，无需重新扫描音频。
- 支持导入和导出 M3U8 播单，保留曲目顺序、重复项与失联条目。

### 播放与桌面
- 为每台 DAC 分别记忆音量和 PCM 音量上限。当音量或上限低于 100% 时，开启 DSD 直通需确认满幅输出。直通会绕过数字音量和上限，请先调低功放或耳放音量。
- Windows 可选用极简系统托盘，支持显示主窗口、播放或暂停、切歌和退出。
- 静默保存续听书签，启动时不会自动播放。可选择播完当前曲目或专辑后停播并释放独占输出，释放未获确认时给出提示。

### 输出健康
- Windows 原生 WASAPI 独占输出新增无锁健康计数和协议握手。信号路径中的折叠面板显示已提交帧、非预期补零帧、欠载和驱动超时，并标记切换设备后的历史快照。这些计数反映软件输出状态，不能证明 DAC 的实际回放结果。

## [1.2.0 源码更新] - 2026-12-13

- 拆分 `src/main/gstreamer-protocol.js`、`src/main/gstreamer-abx-preview.js` 与 `src/renderer/track-format.js`，并新增项目约定 `AGENTS.md`。
- 移除 18 个已退役的旧 foobar2000 播放后端、旧频谱/输出交接及旧 CUE/DAC 授权模块（含 `src/main/foobar-transport.js`），仍在使用的传输安全原语迁入 `src/main/transport-primitives.js`。
- 将 `src/main/playback-coordinator.js` 与 `src/main/main.js` 精简为纯本地 GStreamer 播放协调与生命周期，移除 8 条退役 IPC 通道（`backend:setupStatus/Begin/Complete/Cancel`、`dac:list/prepare/confirm/revoke`）及其渲染端死挂钩；保留 `backend:retry`、`app:safeOwnedExit*`、现有音质、UI 行为、历史曲库来源兼容、CUE/DSD、ABX 互斥抢占与设备释放证据、睡眠定时与安全关闭保护。
- 同步 `installer/public-files.json`（88 个公开文件）、`scripts/package-gstreamer-linux.py` 及 `package.json`/`package-lock.json` 版本号至 `1.2.0`。
- 验证：`npm run lint` 退出码 0（零警告）；`npm run build` 退出码 0（`STILL 1.2.0`，88 个公开文件校验通过）；离线 `npm test` 379 项（359 通过、0 失败、20 项原生跳过，与基线一致）；原生夹具 `npm test` 381 项全部通过；Electron 隔离只读 smoke 31 步（29 通过、2 项可选跳过、0 失败，`nodeExposed: false`）。
- 此更新不含新安装包；未做真实 DAC/WASAPI/DSD 硬件实机验收，也未构建安装包。

## [1.1.4 源码更新] - 2026-12-12

- 仅为可见曲目和当前播放项请求在线封面。缓存淘汰不再触发新查询，未命中和失败的结果保留冷却时间。
- 分开缓存音频探测、曲目、专辑及对比结果，复用相同的在途分析，避免切歌时重复解码整张专辑。
- 直接点播、上一首和下一首在打开本地新曲前等待待处理的音量或静音确认。
- 遇到不兼容或无法解析的曲库与歌词状态文件时保留原件并只读打开；可隔离的异常曲库记录不影响其余曲目读取。
- 大列表点播按曲库版本和顺序引用校验，分批处理且可取消。无实际变化的歌单操作不再写盘或增加修订号。
- 修复 Windows 下 DSD 曲终和状态查询同时发生时，设备释放标志不一致导致播放进程被判为不可用的问题。
- 补全源码构建校验与安装清单，修正 Windows 离线采集测试的中文路径处理。此更新不含新安装包。


## [1.1.3 源码更新] - 2026-12-05

源码提交 [`244f7c06b1b38986c4ba5b5a534137d6837337e4`](https://github.com/fask999/still-player/commit/244f7c06b1b38986c4ba5b5a534137d6837337e4)。

双平台安装包见 [installers-1.1.3-preview.3](https://github.com/fask999/still-player/releases/tag/installers-1.1.3-preview.3)。

- 改善本地切歌与音量调节的并发行为。选曲等待盲听输出释放时，随后提交的静音设置可以继续生效。
- 统一文件选择器和拖放的本地导入预检。刷新曲库时重新核验音频文件和目录身份，常规元数据读取失败仍允许播放可用音频。
- 将响度增益计算的量化余量与原生 PCM 处理对齐。
- Ubuntu 打包保留主进程依赖的设备标识模块，并增加入口加载回归测试。
- 干净检出的 Node 测试 248 项通过、20 项跳过。Windows GStreamer 原生构建通过，离线联动 4 项通过、1 项跳过。ESLint 报告 12 处未使用变量。

## [1.1.3 审查缺陷修复] - 2026-12-03

- **#1 ABX 盲听结果展示**（`src/renderer/hifi-lab.js`）：零作答（`completedTrials === 0` 或 `pValue == null`）仅展示“未作答，无统计结果”，不再将 `Number(null)` 误判为 `0.000 / 显著`；提前结束且已有作答时明确标注“探索性结果”；正常完成会话保留有效 p-value 与显著性结论展示。
- **#2 插播队列过期令牌保护**（`src/renderer/drawer.js`）：移除插播项时使用渲染该行时取得的 `selectionToken`，不再预先拉取新队列令牌绕过过期校验；遇到版本过期自动刷新队列，不以新令牌重试旧行号。
- **#3 外部文件 ABX 采样率换算**（`src/main/hifi-analysis.js`、`src/main/ipc-handlers.js`、`src/renderer/hifi-lab.js`）：为 `hifi-analysis` 新增仅解码文件头的 `probe` 能力（并同步在清理阶段销毁子进程 stdio 防止挂起），`hifi:choose` 返回实际解码采样率与帧数；渲染端彻底移除 `44100` 硬编码猜测，直接选择外部 96 kHz 文件即可按真实采样率换算帧区间。
- **#4 ABX 默认选段与前后端时长上限统一**（`src/main/gstreamer.js`、`src/renderer/hifi-lab.js`）：前后端统一 `ABX_MAX_DURATION_SECONDS = 10`（及下限 `0.2s`），逐帧对比后默认选段同时受 10 秒与样本实际重叠时长约束；手工输入超长或越界区间时在提交前给出明确限制提示并拦截。
- **#5 拖放音频文件直接导入**（`src/main/preload.js`、`src/main/ipc-handlers.js`、`src/renderer/app.js`）：通过受限 `window.still.importDroppedFiles`（基于 Electron `webUtils.getPathForFile`）经独立通道 `library:importDropped` 复用主进程符号链接校验、扩展名过滤与 `library.importFiles` 管线直接导入拖入文件，不再误弹文件选择框，同时保留原有“选择文件导入”按钮功能。
- **#6 不兼容样本对比结果展示**（`src/renderer/hifi-lab.js`）：针对 `status: 'unsupported'` 单独展示采样率或声道布局不匹配原因及 A/B 实际格式规格，不再渲染 `0.000%` 差异比例或 `NaN / NaN`。
- **#7 Bit-Perfect 状态灯与设备独占解耦**（`src/renderer/drawer.js`）：区分设备独占输出与样本未经修改，WASAPI 独占下降低数字音量、静音、音量渐变或应用 TPDF 抖动时不再点亮 Bit-Perfect 指示灯；100% 音量无 DSP/抖动的直通场景保持 Bit-Perfect 点亮。
- **回归测试**（`tests/renderer/review-fixes.test.js`、`tests/review-fixes-main.test.js`）：为 #1–#7 补充 13 项前后端回归测试，全量递归运行 15 个测试文件共 233 项测试（215 通过、0 失败、18 跳过）。

## [Acoustic Gallery 2.0] - 2026-12-02

### UI 架构与视觉体系重做（静室声学画廊 2.0）

- **Design System 2.0 与三套精选主题**（`tokens.css`、`styles.css`、`room.css`、`desktop-controls.css`、`main/settings.js`）：
  - 彻底拆除历史双层 CSS 覆盖栈，合并为单一令牌架构；总 CSS 体积由 `165 KB` 精简至 `90.43 KB`（**-45.2%**）。
  - 新增三套精选主题：**黑曜石画廊 (`obsidian`)**、**暖石墨工作台 (`warm-studio`)**、**宣纸画廊 (`paper-light`)**（浅色模式下进入沉浸听音室仍保持暗色声学画布）。
  - 更改默认外观为**封面真实原色 (`accentMode: 'none'`)** 并默认开启听音页音质规格 (`showAudioSpecs: true`)。
- **播放器主控台 2.0 与非阻塞右侧抽屉**（`drawer.js`、`index.html`）：
  - 底栏新增实时可点击**信号路径胶囊 (`#signalPathPill`)** 与 100% 比特精确数字直通指示灯 (`#volumeBitPerfectDot`)，按 `Bit-Perfect / DSD / SRC / Warn / Shared` 语义着灯。
  - 新增非阻塞式右侧滑出抽屉 (`#stillDrawer`)，整合**统一队列**、仿 Roon 5 节点**可视化音频信号路径**（源音频 → 解码输出 → 应用 DSP → 数字音量与抖动 → 硬件驱动端点）与**曲目技术规格检视器**；按 `Escape` 遵循分层关闭优先级。
- **音频实验室独立全屏工作台**（`hifi-lab.js`）：
  - 将原藏于深层弹窗的 WAV/FLAC 响度与频段分析、A/B 逐帧样本对比、WASAPI 独占 ABX 双盲工作台升格为顶栏一级视图（`data-view="lab"`），提供 BS.1770 LUFS / True Peak / 峰均比仪表盘、Canvas 对数频段能量柱状图及基于秒数与快捷键（`1/2/3/A/B/P`）的 ABX 盲听台。
- **沉浸听音室 2.0 与声学舞台**（`acoustic-stage.js`、`glass.js`、`features.js`）：
  - 基于 20×20 离屏采样提取封面动态主色调注入全局环境光；新增第三舱室标签 **声学舞台 (`#cabinAcoustic`)**，提供 48 段 Hann FFT 实时柱状图+峰值保持、对数包络曲线、镜像声波 3 种可视化模式。
  - 歌词区新增悬停浮现的**环境控制坞 (`#lyricAmbientDock`)**（一键译文切换、`±0.1s` 偏移微调、歌词搜索与设置）以及沉浸全屏切换按钮 (`#immersiveFullscreen`)。
- **曲库工作台、全局命令面板与两栏设置中心 2.0**（`app.js`、`command-palette.js`、`features.js`）：
  - 新增 `Ctrl+K` 全局命令面板（模糊检索命令与本地曲库曲目/专辑/艺术家）、顶栏常驻 `+ 导入` 快捷菜单、全窗口拖拽导入浮层 (`#dropOverlay`)。
  - 曲库新增音质分面筛选（`全部 / Hi-Res / DSD / 无损 / CUE`）、可排序表头、曲目序号与规格胶囊、专辑角标、多碟专辑 Disc 分隔条与技术摘要；设置中心升级为左侧导航+右侧面板两栏布局，内置三套主题与封面模式一键切换卡片。
- **精简界面文字、超高密度平滑频谱、底栏歌名右侧实时歌词与竖屏深度适配**：
  - 移除曲目列表中的序号列（`#` / `.track-index`）与规格列（`.track-spec-cell` / `FLAC 16b/44.1k` 等）、专辑详情页中的格式胶囊组（`.detail-tech-pills`），并彻底删除听音室歌词区悬停浮窗（`#lyricAmbientDock`）；修复窄屏/竖屏（`<= 720px`）详情列表网格优先级覆盖导致歌名列宽度归零的问题，全界面精简冗余说明与辅助文案（总 CSS 精简至 `89.4 KB`，较旧版 `-45.8%`）。
  - 根治原生频谱“1 秒一跳”问题并升级为**真 20Hz 采样 + 超高密度平滑频谱**（`native/gstreamer/still-gstreamer.c`、`acoustic-stage.js`、`glass.js`）：修复监控分支 `still-pcm-queue` 因 `800ms + leaky=downstream` 与时钟同步 `appsink` 形成的 ~1s 丢帧共振循环（扩容至 `512 帧 / 4s` 并改为 `leaky=upstream`），接入 `audiobuffersplit`（`1/20s = 50ms` 精确切片）并调整 `PCM_INTERVAL_US = 35000`，重新编译 `still-gstreamer.exe` 实测 WAV 与 FLAC 均稳定输出 **20.0 次/秒（50ms）** 实时频谱；渲染端 IPC 轮询提速至 12ms，时间域采用解析临界阻尼二阶弹簧物理（60–240Hz 连续过渡），空间域以 5 点高斯核 + Catmull-Rom 三次样条做 10× 视觉过采样（最高 360 条极细垂直渐变丝线 + 480 点连续脊线）；底栏进度条同步提升至最高 320 条空间平滑精细波形。
  - 重做并收紧底栏主控台排版（`index.html`、`drawer.js`、`features.js`、`styles.css`、`room.css`）：横屏与竖屏均将当前句歌词（`#footerLyric`）置于歌名右侧，以极细竖线分隔并带右侧渐隐过渡，点击直接进入听音室歌词页；压缩底栏高度（横屏 `86px → 74px`、竖屏 `114px → 102px`）、缩小首列留白并加宽中间波形进度条、紧凑化按钮尺寸与间距；原实时信号路径指示收敛为底栏右侧工具区的极简发光状态灯按钮（`#signalPathPill`）。
  - 全面优化竖屏布局（`360×640` / `480×800` / `1080×1920`）：右侧抽屉切换为高不透明底部弹出 Sheet、单行不换行横向筛选栏、设置中心紧凑三列主题色卡，以及横竖屏统一的歌名右侧实时歌词布局。
- **自动化验证与多视口视觉审计**（`tests/renderer/redesign-v2.test.js`）：
  - 90/90 前端测试（含 82 项既有回归 + 8 项 v2 KPI 验收）与 112/112 后端 Hi-Fi 测试全部通过；无头 Edge 在 `360×640` 至 `1920×1080` 及竖屏 `1080×1920` 共 8 种视口下 0 横向溢出、0 控制台错误。

## Windows Hi-Fi 候选

- 增加音频工具，可分析 WAV／FLAC、比较样本、按曲目或专辑测量，并在具备读回能力的独占输出上进行 ABX。
- 针对明确的 WASAPI 设备与解码采样率保存固定 SRC 规则。增加曲目／专辑响度和真峰保护，在信号页显示应用处理与实际驱动提交。
- 已核验输出可播放 DSF 与未压缩 DFF，支持独占 DoP 或匹配硬件驱动的原生 ASIO。应用偏好可关闭，普通 PCM 在转换前拦截已有 DoP 载波。



本文件记录 **STILL · 静室**（当前基线版本 `1.3.0`）的历次变更。后续每次项目修改均应同步补充至本日志。

---

## [未发布] - 2026-11-28

### 移除 Apple Music 集成

- 移除主进程与原生 WebView2 Host（`apple-music.js`、`apple-official-web.js`、`apple-diagnostics.js`、`apple-artwork.js`、`native/apple-host/`）及渲染层浏览界面（`apple-browse.js`、`#sourceApple`、`#appleNavigation`、`#appleTopActions`、`#appleContent`），应用收敛为纯本地 Hi-Fi 播放器。
- 保留本地 MusicBrainz / Cover Art Archive 在线封面代理，迁移为 `online-artwork.js` 与 `still-online-art://` 协议；将共享玻璃下拉控件（`createGlassSelect`）样式与浮层标识迁移为 `glassSelect` / `.still-select*` / `--z-select-popover`。
- 移除已冗余的左侧 `.source-rail` 边栏，改为全宽极简顶栏（字标与波形徽标置左，`#audioButton` 音频与设置按钮移至右上角操作区及沉浸页右上角操作栏）。

### Hi-Fi 本地播放后端

- 系统共享输出保留原生 PCM 精度，频谱在独立分支转成浮点。应用端仅在协商需要时重采样，并使用 GStreamer 最高质量档位。
- 相邻同源 CUE 分轨在同一管线内衔接。兼容的 FLAC 和 PCM WAV 文件在同一输出内续播，并滚动补充候选轨。队列、定位和来源切换按实际播放进度核验。
- 音频设置新增实时信号路径，分别显示解码 PCM、应用输出 PCM、数字音量和可核验的端点格式。

### 后端修复（GStreamer 本地播放）

- Windows WASAPI 独占按解码 PCM 的原采样率、有效位深和声道布局打开设备。支持无损容器调整与双声道 DAC 的等电平单声道播放。设备不接受精确格式时显示错误。
- 修复独占输出忽略本地音量的问题。100% 保留原样本值，0% 提交静音。已设置的本地音量随应用重启恢复，实时频谱处理独立的 PCM 副本。
- 成功从曲尾回拖后，按新片段的曲终信号结束播放。到达当前片段末尾时，等待音频输出和频谱分支都结束，再续播或释放输出。
- 连续点击上一首或下一首会按顺序切歌，停止可以取消排队操作。本地切歌与 Apple Music 的后台读回独立进行。取消中的状态保留实际占用的输出，等释放后恢复最后确认的曲目信息。播放控制复用已核验的状态，每次少读一轮本地与 Apple Music。
- 进度条、方向键和歌词行携带本次播放的标识。曲库中同一首歌连续播放时，也能拒绝上一次播放发来的定位请求。
- 系统默认输出的 12 轨连播和手动切歌验证中，设备枚举由 13 次减至 1 次。刷新未改动的外置 CUE 时复用已保存的时长，测试中两份 WAV 音源的元数据打开次数由 2 次减至 0 次。
- **对标 foobar2000 重构 Windows WASAPI 独占与共享音频引擎**（`still-wasapi-exclusive.hpp`、`prepare-gstreamer-wasapi2.ps1`、`build-gstreamer-windows.ps1`、`still-gstreamer.c`、`gst-output.c`、`gst-output.h`、`gst-media-source.c`）：
  - **独占事件周期与流标志对齐**：将 WASAPI 独占 Event 模式缓冲周期从硬编码 `40 ms` 改为按 `IAudioClient::GetDevicePeriod` 默认硬件周期（`DX5 II` 实测 `10.0 ms`）协商，移除独占模式下非法的 `AUDCLNT_STREAMFLAGS_NOPERSIST`，补齐 `AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED` 128 字节硬件对齐重试，以及 Intel SST / RME ADI-2 Pro（Push `100 ms`）与 FOSTEX（Event `50 ms`）设备兼容分支。
  - **无损线格式协商与跨分段拼接**：按 `PCM 32/32 → 32/24 → 24/24 → 16/16` 优先级协商 `WAVEFORMATEXTENSIBLE`（`DX5 II` 全采样率走 `EXT 32/32` 无损容器），修复 `S32LE`/`F64LE` 与无掩码多声道协商失败问题；恢复独占暂存缓冲跨分段拼接与瞬态 `S_FALSE` 保留机制，消除定位或恢复播放后半包补零造成的断音与电流声。
  - **零丢帧暂停恢复与高精度硬件时钟**：独占与共享模式暂停仅调用 `IAudioClient::Stop()`（非跳转清空时不调用 `Reset()`），消除暂停恢复丢帧与静音预填；修复 `exact_sink_gain` 激活时暂停调音量误触发 `FLUSH | ACCURATE` 重定位的问题；引入 `IAudioClock::GetPosition` + QPC 亚毫秒插值时钟，修复共享模式 `delay() == 0` 与独占模式阶梯时钟抖动。
  - **15 ms 正弦 S 曲线音量渐变、反规格化刷新与实时线程优化**：引入 `15 ms` 正弦平滑音量渐变消除调音爆音，启用 `_controlfp_s(_DN_FLUSH)` 消除静音尾段反规格化浮点尖峰，将 TPDF 抖动严格限制在 `≤ 24-bit` 量化路径（`100%` 音量保持 100% 比特精确透传）；共享模式接入 `IAudioStreamVolume`；环形缓冲扩容至 `1000 ms`，渲染线程启用 `Pro Audio` MMCSS + `TIME_CRITICAL`，关闭独占播放期 `15 ms` `monitor_timer` 轮询改用 `2000 ms` 超时看门狗，并将 `appsrc` 块大小提升至 `64 KB`、解码队列扩容至 `64 buffers / 400 ms`（重新编译部署 `still-gstreamer.exe` 与 `gstwasapi2.dll`）。

### 前端修复（`resources/app/src/renderer/`）

#### 修复（Fixed）
- **Apple Music 骨架屏崩溃**：将 `trackMode`、`albumMode` 提升至 `createApp` 顶层作用域，修复 Apple Music 加载骨架屏时触发 `ReferenceError: albumMode is not defined`（`app.js`）。
- **窄屏响应式布局回归**：将 `@media(min-width:1450px)`、`@media(max-width:1100px)`、`@media(max-width:900px)`、`@media(max-width:720px)` 恢复至 Obsidian Gallery 基础样式之后，修复窄屏下顶栏高度被锁死 `64px` 及搜索框/内边距被覆盖的问题（`room.css`）。
- **按钮禁用状态被覆盖**：`button()` 在异步点击回调执行期间追踪显式 `.disabled` 写入，防止 `finally` 误将回调中主动禁用的按钮重新启用（`app.js`）。
- **进度条值被旧 `max` 截断**：`updatePlayer()` 改为先设置 `#seek.max` 再设置 `#seek.value`（`app.js`）。
- **频谱淡出除零 / `NaN`**：修复 `createSpectrumController` 淡出衰减公式在边界时间下可能产生 `NaN` 或越界值的问题（`glass.js`）。
- **外观取色器空指针**：为 `appearanceControls` 全部事件回调添加空值判断，避免弹窗关闭后原生取色器事件抛出 `TypeError`（`glass.js`）。
- **桌面控制兜底区块缺失**：修复 `section(title, ...children)` 忽略子元素导致未启用桌面控制时提示文案不渲染的问题（`features.js`）。
- **弹窗/输入竞态与重复提交**：
  - 修复 Apple 新建歌单与本地歌单命名弹窗双回车重复提交及 `result.item?.title` 空值读取（`app.js`、`features.js`）。
  - 为 `#appleRefresh`、`#appleCollectionRefresh`、`importMusic`、`refreshLibrary` 增加并发防重入守卫（`app.js`）。
  - 修复快速连按 `ArrowLeft`/`ArrowRight` 跳转互相覆盖的问题（累计目标并校验当前曲目身份）及全局 `Space` 与 `#lyricsScroll` 的按键冲突（`app.js`）。
  - 修复 `showAudioSettings` 输出设备选择在弹窗关闭后的竞态与 `readAppleGenres()` 永久缓存空数组的问题（`app.js`、`features.js`）。
  - 修复 `syncSortControl()` 读取 `opt.getAttribute('value')` 及 `openDialog`/`closeDialog` 对 `closeContextMenu` 的空安全防护（`app.js`）。
  - 修复 `dac-authorization.js` 过期的 `dac:list` 覆盖最新列表问题，改用 `app.tryInvoke` 展示真实后端错误信息，并在 `finally` 中守卫 `current()`（`dac-authorization.js`）。
  - 修复 `backend-setup.js` 显式操作错误与复制目录反馈被紧随其后的 `refresh()` 立即覆盖的问题（`backend-setup.js`）。
  - 修复 `desktop-controls.js` 设置弹窗关闭后侧栏定时停止徽标不更新以及打开面板时每秒重复重建计时器的问题（`desktop-controls.js`）。
  - 修复 `library-state.js` 增量更新原地修改旧快照 `tracks` 数组的问题（`library-state.js`）。
- **搜索无结果误弹出导入按钮**：将导入按钮显示条件由 `.content:has(.empty)` 改为 `.content.is-library-empty`（`app.js`、`room.css`）。

#### 性能与内存泄漏优化（Performance & Stability）
- **播放高频 tick 降载**：`updatePlayer()` 新增纯进度更新快速路径，跳过冗余的连接状态、`JSON.stringify`、`updateControlAvailability()` 与 `glass.playerChanged()` 调用，并将曲目查找改为 O(1) 的 `libraryStore.getTrack()`（`app.js`、`glass.js`）。
- **歌词同步与渲染优化**：
  - `timeline.lineIndex()` 对有序歌词改用二分查找（`timeline.js`）。
  - 移除 `activeLine < 0` 时 60fps 重复 `syncLyricProximity()`；逐词歌词缓存 `--word-progress` 跳过无变化写入；逐行歌词改为按下一句时间边界定时触发并在页面隐藏时暂停（`features.js`）。
  - 退出沉浸页时清空 `#cabinQueueBody`、`#sleeveNeighbors` 并取消未完成的曲目分片渲染，防止旧封面残留或后台继续加载（`app.js`、`features.js`）。
- **观察器与生命周期清理**：
  - `clearContent()` 自动 `disconnect()` `attachSlidingPill`（`ResizeObserver`）和 `createGlassSelect`（`MutationObserver`，同步支持 `<fieldset disabled>` 与 `CSS.escape`）（`app.js`）。
  - 各渲染模块新增 `dispose()`，`bootstrap.js` 在 `pagehide`/`beforeunload` 统一释放监听、定时器与 IPC 订阅，启动后清空 `window.StillModules`（`app.js`、`features.js`、`glass.js`、`desktop-controls.js`、`backend-setup.js`、`bootstrap.js`）。
- **GPU 与资源占用优化**：
  - 频谱条改为直接更新量化 `transform: scaleY(...)` 并跳过未变化频段；移除无效的 `document.body` `--playback-fraction` 写入与已隐藏侧栏 `renderRail()` DOM 构建（`glass.js`、`features.js`）。
  - 沉浸页背景图改为仅在沉浸模式按需加载，并在淡出结束后释放旧图层 `<img>`（`glass.js`）。
  - 将 `moonlit-lake-v1.png` 限定至 `.listening:not(.has-cover-backdrop) .ambient-room::before` 惰性加载；移除隐藏态悬停按钮的 `backdrop-filter` 并清理死选择器（`room.css`）。
- **安全与体验增强**：收紧 `isSafeCoverUrl()`（校验 64 位哈希封面文件名与 `data:image/` 2 MB 上限）；校验并钳制歌词字号/行高 CSS 变量；持久化 Apple 搜索历史并记住本地视图滚动位置；复用 `zhCollator` 并缓存专辑/艺术家分组（`app.js`、`features.js`）。

#### 可访问性（Accessibility）
- 提升非当前句歌词及译文对比度（主文本 `rgba(244,245,248,.52)`、译文 `rgba(232,235,242,.48)`）（`room.css`）。
- 为设置页标签补齐 WAI-ARIA（`role="tabpanel"`、`aria-controls`、`aria-labelledby`、roving `tabIndex`）与方向键/`Home`/`End` 键盘导航（`features.js`）。
- 对话框关闭后恢复焦点至触发元素，`Escape` 优先关闭右键菜单，右键菜单关联 `aria-labelledby`（`app.js`）。
- 为 `index.html` 中带 `aria-label` 的容器补齐语义 `role`（`img`/`region`/`group`）（`index.html`）。

#### 四阶段深度优化与架构重构（Round 2）
- **第 1 批（缺陷与生命周期修复）**：
  - 修复进出听音页与指针点击 `.track-play`/`.lyric-line` 劫持键盘焦点的问题，`Space` 稳定控制播放/暂停、`ArrowLeft`/`ArrowRight` 稳定快进快退，同时保留键盘 `Enter`/`Space` 激活与 Roving Tabindex 导航（`app.js`、`features.js`、`index.html`、`room.css`）。
  - 修复后台元数据封面增量更新（`revision` 不变）后 `groupCache` 未失效导致切页丢失新封面的问题（`app.js`）。
  - 退出听音页即刻释放 `#coverBackdropA/B/C` 全屏背景图层，并为跨淡入淡出 `transitionend` 增加 `opacity` 校验与 800ms 兜底回收（`glass.js`、`features.js`）。
  - 为 `createGlassSelect` 与 `attachSlidingPill` 补齐 `dispose()`，修复设置弹窗反复开关造成的 `scopedObservers` 与分离 DOM 泄漏（`app.js`、`desktop-controls.js`）。
  - 修复点击歌词跳转未恢复自动跟随、`offsetWrites` 已落盘条目未驱逐、重叠时间戳歌词行（双路径 `prefixMaxEnd`）高亮断档、搜索/排序未重置 `scrollTop`、`commitPlaybackOrder` 强转 ID 类型、以及 `desktop-controls` 空闲定时器/双订阅/Shift+标点热键录制问题（`timeline.js`、`features.js`、`app.js`、`desktop-controls.js`、`glass.js`）。
- **第 2 批（渲染管线、GPU 降载与大曲库性能）**：
  - 底栏频谱由 96 个 DOM 节点重构为单个 HiDPI `<canvas class="spectrum-canvas">`，缓存主题色并在单次 2D 绘制中按播放进度精确裁切着色，消除每帧 `getComputedStyle` 与 DOM 样式重算（`glass.js`、`room.css`、`app.js`）。
  - 听音页背景封面改为 `160×160` 离屏 `<canvas>` 一次性预模糊，移除隐藏态弹层/气泡的常驻 `backdrop-filter`，并将静态环境背景转换为 `moonlit-lake-v1.webp`（`1.81 MB → 53.8 KB`，体积缩减 `97%`）（`glass.js`、`room.css`、`assets/moonlit-lake-v1.webp`）。
  - 本地大曲库（`> 120` 首）引入视口虚拟滚动、容器级事件委托、大专辑/艺术家网格 `rAF` 可取消分片渲染与 O(1) 当前曲目索引查找；优化 `#seek` 悬停矩形缓存、`syncLyricProximity` O(1) 邻近行更新与无闪烁 `cover()` 占位切换（`app.js`、`features.js`、`cover-pool.js`）。
- **第 3 批（核心听歌交互与产品体验升级）**：
  - 新增本地专辑快捷菜单与集合详情溢出操作（整张播放/全部加入临时队列/全部添加到播放列表），支持本地曲目表 `Ctrl/Meta/Shift` 多选悬浮批处理栏与歌单详情委托拖拽排序（含并发变更过期保护）（`app.js`、`features.js`、`room.css`）。
  - 底栏新增快捷队列（`#footerQueueButton`）、实时音频输出提示入口（`#footerAudioOutput`）、音量滚轮微调、点击时长切换剩余时间，以及 `M` 静音、`L` 听音页、`Ctrl+←/→` 切歌、`↑/↓` 音量快捷键、定位当前播放曲目与搜索结果计数；移除歌词页右上角快捷工具栏（译文开关、`±0.1s` 偏移微调、搜索歌词图标）以及封面下方的歌词来源文字（`#lyricsSource`）与「官网」按钮（`#appleOfficialLyrics`），减少界面文字干扰（相关功能仍在「歌词设置」中提供）（`app.js`、`features.js`、`index.html`、`room.css`、`styles.css`）。
  - `notify()` 支持消息队列、未读错误保护、悬停暂停与点击关闭；统一全站磨砂玻璃 `data-tooltip` 气泡并修复 `900px` 顶栏折行右侧留白、`720px` 矮横屏听音布局及弹层 `5px` 滚动条一致性（`app.js`、`room.css`、`index.html`）。
- **第 4 批（架构减债、模块解耦与单测闭环）**：
  - 拆分巨型 `app.js`（缩减约 `26%` 行数），独立抽取封面缓存池 `cover-pool.js`、统一弹层管理与键盘交互原语 `popover.js`（含单次 `Escape` 冒泡隔离）及 Apple Music 浏览模块 `apple-browse.js`（`index.html`、`bootstrap.js`、`app.js`）。
  - 清理未加载遗留文件（`backend-setup.js`、`dac-authorization.js`、`dac-authorization.css`）与死代码（`renderRail`、隐藏 `.lyric-timing-controls`、遗留 `#appleConfigure`/`#ciderPrerequisite`），在 `room.css` 建立 `:root` 层级与磨砂令牌并去除三层历史覆盖冗余样式（`room.css`、`styles.css`、`media-enhancements.css`、`glass.js`、`features.js`）。

#### 验证（Verification）
- 使用应用内置 Node 运行时（`ELECTRON_RUN_AS_NODE=1 Still.exe`，Node v24.22.1）执行全量 10 个渲染层模块与 4 个测试套件语法检查：14/14 全部通过。
- 执行新增渲染层全量单元与集成回归测试套件（`tests/renderer/batch1-fixes.test.js`、`batch2-perf.test.js`、`batch3-ux.test.js`、`batch4-arch.test.js`）：**83/83 全部通过**（0 失败，0 跳过）。
- 使用无头 Edge CDP 在 `360×640` 至 `1600×960` 共 6 档视口下复核布局与计算样式：零横向溢出（`horizontalOverflow === false`）。
