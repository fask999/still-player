# STILL · 静室的本地播放

本地音乐由 GStreamer 解码并以原生 PCM 进入输出链。系统共享输出由音频系统协商格式，匹配时保留解码样本值。协商降采样时，应用使用 GStreamer 的最高质量档位。音量在输出格式确定后按本地设定衰减。

频谱从独立分析分支读取 PCM，沿用 4096 点周期 Hann、48 个对数频带和 RMS dBFS 标定。暂停、停止或切歌时，旧频谱帧会失效。

播放时打开「音频与设置 → 音频 → 音频信号路径」，可以查看解码 PCM、应用输出 PCM、音量及可核验的端点格式。PCM 有效位和容器宽度分别显示。WASAPI 独占数据来自驱动打开的 PCM 格式，ALSA 硬件直通数据来自已打开硬件流的参数。系统共享混音之后的格式，以及 DAC 实际接收的数据，需要独立测量。

## Windows x64

打开安装目录中的 `Still.exe`。程序使用 `resources/gstreamer/win32-x64` 中的 GStreamer 1.28.9 和自带播放进程。Windows 的曲库、列表、歌词及偏好仍从 `%LOCALAPPDATA%\STILL` 读取。

在「音频与设置 → 音频」的「本地播放输出」中选择标有「WASAPI 独占」的 USB DAC 端点，然后开始播放。播放器使用随应用部署的 WASAPI2 输出打开所选端点。设备忙、禁用独占、断开或无法协商原采样率及有效精度时，播放会显示错误。停止或更换设备会关闭本地音频流。暂停可保留已打开的音频流。

WASAPI 独占按解码后的 PCM 原采样率、有效位深和声道布局向设备驱动请求格式。设备允许时，可无损调整 PCM 容器和声道排列，立体声设备可等电平复制单声道。驱动在打开时决定可用格式，PCM 原采样率高于 192 kHz 的音源也按实际格式查询。ALSA 硬件直通同样要求设备保留原采样率和精度。

本地音量 100% 时绕过数字衰减，输出保留原样本值。其他音量在送入设备缓冲区前按设定衰减，0% 提交静音。调节过的本地音量会跨应用重启保存。频谱单独读取 PCM 副本。专用 DSD 路线需要明确启用和核验。PCM 路线会拦截原生 DSD 或可识别的 DoP 载波。

## Ubuntu 20.04 x64

在 Ubuntu 20.04 桌面会话中安装 GStreamer 1.16 系列运行时及音频插件，再解包和启动。

```sh
sudo apt install gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav \
  gstreamer1.0-pulseaudio gstreamer1.0-alsa
tar -xzf Still-GStreamer-linux-x64.tar.gz
./Still-GStreamer/Still
```

本地库及偏好默认存于 `${XDG_DATA_HOME:-$HOME/.local/share}/STILL`。可通过 `STILL_DATA_DIR` 指定备用资料目录。

系统默认输出跟随桌面音频配置。要直接打开 USB DAC，在「本地播放输出」选择相应的 ALSA 硬件直通设备。STILL 使用 `hw:` PCM 绕过混音，设备或相应硬件子流被占用时播放会显示错误。部分声卡有多个硬件子流。

## 分轨与连续播放

在顺序或列表循环模式中，连续选中同一音源内的相邻 CUE 轨时，播放进程保留解码器与输出，PCM 在分轨边界直接衔接。进度、当前曲目、封面、歌词和定位随逻辑音轨切换。同一段最多预备 99 轨，其中包含当前轨。循环回到列表起点时重新打开输出。

独立的单声道或双声道 FLAC、PCM WAV 文件也可连续衔接。相邻文件须属于相同容器类型、采样率、声道配置和精度，助手逐个核验文件身份后，才把下一文件交给同一播放管线。每批最多保留当前轨与 16 首候选，播放过程中补充。每次应用侧预查使用最多 250 毫秒。有不兼容格式、预查未赶上、临时队列优先、单曲循环或随机播放时，按当前播放顺序逐首打开。向队列插入下一首或手动定位时，助手可以刷新已提交的下一轨并恢复当前曲目位置。

导入 CUE 和它引用的音频文件时，将它们保留在导入的文件夹结构中。分轨以每个音轨的 `INDEX 01` 为起点，以同一文件中下一轨的起点或文件末尾为终点。跨文件 CUE 按各自文件的边界播放。定位与进度按当前轨计时。

FLAC 整轨文件内含标准二进制 CUESHEET 时，可直接导入该文件或所在文件夹。每首歌从 `INDEX 01` 对应的采样开始，到下一音轨的 `INDEX 01` 或末尾的 lead-out 为止。二进制 CUESHEET 只记录音轨编号和位置，没有可用的分轨标题时会显示轨号。

已经导入过的 FLAC 整轨文件可通过刷新识别分轨。旧的播放列表保留原曲目和重复项。能核验分轨关系的旧内嵌子曲沿用原曲目 ID，其中旧的内嵌文本 CUE 可从可读取的 `CUESHEET` 标签恢复。

连续播放、信号路径和直通输出的界面与行为参考了专业播放器的公开说明。 [foobar2000 功能](https://www.foobar2000.org/?page=Overview) · [Roon 信号路径](https://help.roonlabs.com/portal/en/kb/articles/signal-path) · [Audirvāna 独占输出](https://audirvana.com/exclusive-playback-technology/) · [GStreamer 连续播放](https://gstreamer.freedesktop.org/documentation/playback/streamsynchronizer.html) · [GStreamer 重采样](https://gstreamer.freedesktop.org/documentation/audioresample/index.html)


## 音频工具与独占 PCM

从 Still.exe 打开「音频与设置」→「音频」→「音频工具」。WAV／FLAC 可经系统文件选择对话框授权，也可选现有曲库曲目。CUE 曲目沿用曲库的子曲解析、文件身份与半开区间。单曲和专辑分析使用离线 GStreamer 解码，不占音频设备。样本比较报告逐帧差异、重叠范围和可证实的偏移。可取消当前分析。专辑测量使用曲库内同一专辑及专辑艺术家的有效曲目，按碟号及曲号排列，最多 100 曲。

Windows 私有 WASAPI2 的有效位策略默认「保留有效位」。可对当前独占设备和解码源采样率单独设定目标率，删除规则后沿用源率。固定目标首次打开时读取端点实际格式，确认率和适用的原有效位后提交。SRC 通过 F64 和 GStreamer quality 10 执行，最终端点量化由 WASAPI2 完成。发现设备不接受目标、当前实开的表示精度不足或首包无法核验时，播放报告原因。对无可信原率的格式，规则状态显示待定。同一曲目启用 SRC 或响度处理时单独打开，定位重新计算新区间。

响度可按曲目或按专辑设定，目标为 −80 至 −5 LUFS，真峰天花板为 −20 至 0 dBTP。应用以相同源身份、曲目区间和 SRC 配置的测量约束增益。缺数据时维持单位增益。信号页分别显示解码、应用级处理、实际有效驱动提交和端点格式。DAC 锁态、电气与模拟测量需要独立证据。

ABX 使用支持有效位策略和提交读回的 Windows WASAPI 独占输出。两段需相同源率、声道布局和可核对的零偏移，区间为 0.2 至 10 秒的半开源帧范围。相同的独占路径用 24 位固定 PCM 预检两段。每次先以暂停状态打开，读取并核对端点格式后开始提交。保留相对电平是默认，匹配响度只衰减。暂停会释放预览输出，继续时重新打开所暂停的位置。换设备、常规开播或退出先完成私有输出释放。选择完成后只有 ABX 会话显示映射、正确数和单尾二项概率。提前结束显示已完成的探索结果。

`gstreamer-audio-preferences.json` 存在应用的数据目录，沿用版本 1 与旧的有效位字段。新增 `pcm` 和 `dsdMode` 在显式保存后写入。关闭响度、删除设备率规则与关闭 DSD 可撤回对应行为。Linux 保留常规 PCM。当前 helper 未握手声明的控制会隐藏。

## Windows DSD 路线

DSF 或未压缩 DFF 需要选中已核验的明确输出。WASAPI DoP 支持已确认载波的独占 Event 或 Push，使用 24 位打包或左对齐 24-in-32。ASIO 需要与该设备匹配的 x64 硬件注册名、CLSID 和驱动实际 DSD 模式、位率及通道类型回读。包装驱动和未经核对的设备不可作为匹配证据。PCM 路在原始解码之后、布局转换与处理之前拦截 DoP WAV／FLAC 和可识别的混标记流。

独立验证端点/USB 绑定、支持的位率与实际打开参数后，将 `gstreamer-dsd-endpoints.json` 放在应用数据目录并重新启动。该文件是受信的本地端点资料，界面只读取可选路线，不能提交端点授权资料。根对象为 `{"version":1,"routes":[...]}`。DoP 条目字段为 `deviceId`（应用输出的完整 `wasapi:` ID）、`mode:"dop"`、`bitRate`、`wasapiMode:"event"|"push"` 和 `containerBits:24|32`。原生条目字段为 `deviceId`、`mode:"asio-native"`、匹配注册名 `driver` 和带花括号的 `clsid`。每个输出每个模式单一配置。播放时核对本次文件与路线并以驱动实际打开为准。确认配置出现后，在「音频」选择 DSD 路线并保存。选择关闭或移除该记录可撤回。应用的 PCM 音量和处理均不会改写 DSD 载荷。


## 从源码构建 Windows x64 播放组件

使用项目固定的 GStreamer 1.28.9 MSVC x64 开发 SDK 和 Visual Studio 2022 x64 C++ Build Tools。在源码根目录运行下面的命令，将 SDK 路径和缓存目录改为本机的绝对路径。

```powershell
powershell -NoProfile -File scripts/build-gstreamer-windows.ps1 -BuildOnly `
  -SdkRoot $sdkRoot -CacheDirectory $buildCache
```

构建脚本校验固定的 gst-plugins-bad 源归档。首次下载后可将同 SHA-256 的归档放入缓存，供离线复建。脚本打印本次输出目录中的 helper 和 WASAPI2 DLL。安装包将两者分别放入以下路径。

- `resources/app/native/gstreamer/bin/win32-x64/still-gstreamer.exe`
- `resources/gstreamer/win32-x64/lib/gstreamer-1.0/gstwasapi2.dll`

运行时从 `resources/gstreamer/win32-x64` 加载插件和扫描器。注册表缓存保存在独立用户数据目录。播放进程经标准输入与输出使用协议 1。兼容旧 helper 和未产生有效驱动提交的代际，信号页显示未知。文件分析以同一个 helper 的 `--hifi-scan-v1` 入口启动独立进程，核对已授权文件身份后再读取。

## 运行公开合成回归

在源码根目录准备锁定的 npm 依赖，运行以下几组测试。

```powershell
node --test tests/gstreamer-*.test.js tests/hifi-*.test.js
```

Windows 原生套件另用一次全新的工作目录。`$buildDir` 是上述 `-BuildOnly` 打印的目录。`$runtimeRoot` 是隔离的测试运行时，需包含上述同一次构建的 DLL、GStreamer 的 bin、插件库和扫描器。SDK 的 `gst-launch-1.0.exe` 与 `gst-inspect-1.0.exe` 仅用作测试工具。独立 PCM 参考需要 `rawaudioparse`。

```powershell
pwsh -NoProfile -File tests/hifi-native.ps1 -BuildDirectory $buildDir `
  -SdkRoot $sdkRoot -RuntimeRoot $runtimeRoot -VcVars $vcVars `
  -WorkDirectory $newTestDirectory
```

合成信号由 `tests/fixtures/hifi/make-corpus.cjs` 写到临时目录。在固定 GStreamer 上独立生成 FLAC 和 SRC 参考，测试使用 filesink 与模拟 COM 对象。语料涵盖 WAV、FLAC、CUE、DSF、未压缩 DFF、DoP 拦截、响度、真峰、量化及异常输入。内嵌 FLAC CUESHEET 夹具可用 FLAC 1.5.0 与 `tests/fixtures/hifi/make-embedded-cuesheet.cjs` 复建。原生套件保留每个命令的输出及退出码，回归覆盖实际 helper 的协议、受限 IPC 和 WASAPI2 位深合约。硬件 DoP 或 ASIO 接收、操作系统层输出和正式安装回滚需分别实测。

