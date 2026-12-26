# Windows x64 自动发布

发布由 [Publish verified Windows release](https://github.com/fask999/still-player/actions/workflows/release-publish.yml) 管理。它调用 [Windows release candidate](../.github/workflows/release-candidate.yml) 构建并验收安装包。仅原仓库维护者 `fask999` 可以触发这些流程。

| 触发方式 | 操作 | 能否写入 GitHub Release |
| --- | --- | --- |
| 在 `main` 上手动运行发布工作流 | 构建、安装验收、复核和发布说明预览 | 否 |
| 推送 `release-candidate/<版本号>` 分支 | 对该分支做同样的检查 | 否 |
| 新建并推送与源码版本一致的附注标签 `v<版本号>` | 在这次标签运行中重新构建，验收通过后自动发布 | 是 |

普通 `main` 推送只跑源码 CI。手动演练示例使用 GitHub CLI。

```powershell
gh workflow run release-publish.yml --repo fask999/still-player --ref main
```

在 Actions 的运行摘要中查看发布说明预览。下载 `still-public-*` 可检查本次生成的安装包、配套源码、校验文件和两份内部清单。安装验收记录见 `still-setup-proof-*` 中的 `setup-acceptance.json`。这两份 Actions 工件保留 30 天。演练不会为正式发布预选二进制文件。

## 发布下一个版本

1. 更新 `package.json` 以及 `package-lock.json` 的顶层和根包版本，使用三段数字版本。给 `CHANGELOG.md` 增加 `## [版本号]` 二级标题和面向用户的正文。确认后提交并推送到 `main`。
2. 在该提交完成只读演练，检查安装记录和发布说明。设备播放、桌面操作和实际升级仍需另行验收。
3. 确认本地 HEAD 就是批准发布的提交，然后为**尚未使用的新版本**推送普通附注标签。下列命令会启动正式发布。

```powershell
$version = (Get-Content -Raw -Encoding UTF8 package.json | ConvertFrom-Json).version
git tag -a "v$version" -m "STILL v$version"
if ($LASTEXITCODE -eq 0) { git push origin "refs/tags/v$version" }
```

轻量标签、强制更新、错误版本、旧式候选 JSON 或包含指定文件 SHA-256 的附注均不能授权新构建。已经发布的版本保留原有标签和附件。旧标签的历史工作流不会随 `main` 更新。

## 构建和验收

- 构建任务使用只读仓库权限、固定提交的 Actions 和锁定的 Node 版本。Windows 执行 `npm ci --ignore-scripts --no-audit --no-fund`、lint、测试和源码构建检查。脚本 [prepare.ps1](../scripts/release-ci/prepare.ps1) 随后下载并核对 Electron、NSIS、GStreamer SDK、微软运行库和上游源码的长度与 SHA-256。
- [工具清单](../installer/release-tools.json) 中的 `upstreamArchive` 固定指向 v1.4.0 源码附件。这里只取 [源码清单](../installer/gstreamer-source.json) 中逐项校验的 24 份上游归档。应用、原生 helper、修改版 WASAPI2 插件和配套源码包都从本次检出生成。更新 GStreamer 时应连同运行时、来源和许可清单一起审核。
- 构建生成的工件只含三个公开附件、`BUILD-INFO.json` 和 `RELEASE-INFO.json`。后续任务按工件 ID 下载并核对摘要、提交、运行 ID、尝试次数、源文件快照、清单和各文件字节。安装验收和正式发布使用同一份工件。
- [安装验收](../scripts/release-ci/accept.ps1) 仅在全新的 GitHub 托管 Windows x64 虚拟机上静默运行。检查每个安装文件、注册表、安装凭据和快捷方式，确认重复安装返回 22，卸载后保留模拟用户数据及未知文件。不要在个人电脑上运行该脚本。
- 如需只在本地打包，在 Windows x64 的干净检出中安装锁定的 Node 版本、Visual C++ x64 工具和 npm 依赖，完成源码检查后运行下列命令。构建目录必须是新路径，结果位于其 `bundle` 子目录。不要传入 GitHub 令牌。

```powershell
$stage = Join-Path $env:TEMP ("still-package-" + [guid]::NewGuid())
powershell.exe -NoProfile -NonInteractive -File scripts/release-ci/prepare.ps1 -Stage $stage
```

## 发布与故障处理

只有正式发布任务具有 `contents: write`。它复核标签对象及目标提交、工件来源和文件内容，确认没有同名草稿或正式版后创建新草稿。只上传 Windows x64 安装包、GStreamer 对应源码 tar 包和版本化的 SHA-256 校验文件。所有附件重新下载并校验后，再检查草稿与标签，最后公开并设为最新版本。

若下载或验收失败，先查看首个失败步骤。临时故障可在核实没有同名草稿后选择 **Re-run all jobs**，避免跨尝试混用工件。创建草稿后若发生错误，流程会保留草稿供维护者核对，不自动续传、覆盖或删除。若需修正已打标签的源码，请提交修复并使用新版本，保留原始标签。
