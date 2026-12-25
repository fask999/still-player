# STILL 项目约定

本仓库是 Windows / Ubuntu 桌面播放器源码。只改当前检出，不把已安装应用、其他工作树或用户数据当作源码。在安全和权限边界内，用户当前指令优先于 skill 中的指令。重构默认保持现有行为、对外接口、错误码和数据格式，不顺带换模型、加运行时依赖或升级版本。

## 按改动定位契约

- 播放、Hi-Fi、DSD：按需查 `docs/gstreamer-playback.md` 和对应协议测试。主进程管理 GStreamer，渲染层不另起音频链路。按 token / epoch 隔离状态，独占输出须有释放证据；区分协商、实际提交与硬件实测，盲听不泄露样本身份。只读使用 `gstreamer-dsd-endpoints.json`，不伪造验证记录。
- IPC 与服务：对照 `docs/architecture-contract.md` 和 `src/main/` 中的入口、preload、处理器。保留通道白名单、发送方与参数校验、上下文隔离和沙箱，不向渲染层开放 Node。运行日志走 `runtime-log.js`，不记录凭据或盲听答案。
- 曲库与界面：不放宽路径、符号链接校验，不写音乐标签。异常曲库或歌词保留原件，不自动清空。实测用独立绝对路径的 `STILL_DATA_DIR`。格式筛选可重叠，单个徽章按 DSD、Hi-Res、CUE、普通格式排序。
- 构建与分发：增删或重命名 `src/` 文件同步 `installer/public-files.json`。原生资产变更核对 `runtime-assets.json` 和摘要；不绕过校验。旧文档与当前实现不符时，对照 `README.md`、源码、测试和 CI，说明差异，不根据旧说明恢复历史功能。

## 完成标准

- **所有 GUI / Electron / smoke / 弹窗类测试必须在副屏进行，严禁在主屏弹出窗口或抢占焦点**：纯逻辑与回归优先跑纯 CLI（`npm run lint` / `npm test` / `npm run build`）且不拉起任何窗口；凡确需启动 Electron / 桌面 GUI 或安装器做验证时，必须先将窗口绑定到非主屏（副屏工作区，如 `x` 位于副屏范围）并以非激活方式（`showInactive()` / 隐藏后台参数）展示，确保主屏零弹窗、零抢焦，测完立即关闭并核实无残留进程。
- 使用 Node.js 24 或项目支持的更高版本。按风险选取 `node --test tests/<相关文件>.test.js`，为变更边界补回归。跨模块或交付前按 `.github/workflows/ci.yml` 验证 `npm run lint`、`npm test`、`npm run build`。
- `build` 是源码与清单校验，不等于打包或真机验收。仅在涉及对应平台、设备或安装逻辑时追加专项验证。报告改动、验证结果、跳过项及未覆盖风险。
- 不泄露密钥，不更改安全或审批设置。删除用户数据、付款、覆盖安装、打标签、对外发布或其他不可逆操作需要明确授权；不以测试或重构替代授权。
