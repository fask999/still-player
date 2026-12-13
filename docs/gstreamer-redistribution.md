# GStreamer redistribution for STILL 1.1.3

The Windows x64 Setup installs GStreamer **1.28.9**, including a modified LGPL WASAPI2 plugin, under `resources/gstreamer/win32-x64`. License texts are in `share/licenses`. The installed `share/sources/gstreamer-source.json` identifies the source asset by filename, length and SHA-256. Obtain it from the same release page as Setup. The tarball contains `SOURCE-INDEX.json`, the versioned source inputs, licenses, Cerbero recipes and patches, and STILL's WASAPI2 sources and build scripts. [STILL 1.1.3 release](https://github.com/fask999/still-player/releases/tag/v1.1.3)

GStreamer, its bundled LGPL plugins, GLib and the GStreamer FFmpeg libraries retain their respective GNU library licenses. The source index identifies the license and exact inputs for each included component. The STILL-exclusive WASAPI2 changes are marked in the derived source files. You may modify and replace the compatible shared libraries and debug modifications to them. Close STILL before replacing DLLs in the runtime directory and retain the API and architecture that the application expects. The installer and original release hashes describe the distributed bytes. [GNU LGPL 2.1](https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html)

Windows provides the Universal CRT. Setup carries three unmodified app-local Microsoft Visual C++ 2022 x64 runtime DLLs, version **14.44.35211.0**. The runtime lock identifies the Microsoft-signed files, verified public-build CodeView paths, exact installer and redistributable terms. [Microsoft Visual Studio redistribution](https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution)

The shipped plugins target local audio decoding, playback, sample conversion and output, including WASAPI, WASAPI2 and ASIO. The GStreamer FFmpeg flavor comes from the Cerbero FFmpeg 7.1 recipe and uses shared LGPL libraries. AC-3 and DTS decoding use that library. Dolby, DTS and other codec patent rights are separate from the software copyright licenses. The package whitelist excludes SDK-only encoders, DVD plugins, LCEVC, and GPL-linked plugins. The ASIO plugin sources, including their declared interface header, are in the official gst-plugins-bad archive. An ASIO hardware driver is obtained independently from the hardware vendor. [GStreamer licensing advisory](https://gstreamer.freedesktop.org/documentation/application-development/appendix/licensing.html) · [FFmpeg licensing](https://ffmpeg.org/legal.html)

The Electron 45.1.0 `ffmpeg.dll` is a second shared library. Its corresponding source is the Chromium FFmpeg tree specified by Chromium 156.0.8078.49's DEPS, plus Electron's versioned FFmpeg patches and GN inputs. Both the Chromium FFmpeg archive and Electron's tagged source are included in the source asset. The Electron and Chromium notices retain their own applicable terms. [Electron release](https://github.com/electron/electron/releases/tag/v45.1.0) · [Chromium DEPS](https://chromium.googlesource.com/chromium/src/+/156.0.8078.49/DEPS)

## Distribution inputs and preparation

Use the x86_64 MSVC 2022 development extraction of the locked GStreamer installer. `installer/gstreamer-runtime.json` records each SDK leaf, its source and prepared digests, the patched plugin path, and the platform DLLs that Windows provides. For vendor files with a GStreamer build path in the PE CodeView record, preparation retains the PDB basename and zero-pads the remaining path field. `installer/gstreamer-source.json` records every upstream archive, its offline filename, SHA-256 and recipe, along with the hashes of the generated WASAPI2 sources. [Official GStreamer installer directory](https://gstreamer.freedesktop.org/pkg/windows/1.28.9/msvc/) · [Cerbero release build recipes](https://gitlab.freedesktop.org/gstreamer/cerbero/-/tree/efda998b6e8032a8ed785a70000a63d337898f82)

From the STILL source root on Windows, use the pinned inputs and place the outputs on a build volume.

```powershell
node scripts/prepare-gstreamer-distribution.js --fetch <source-cache>
```

Place the verified `gst-plugins-bad-1.28.9.tar.xz` in the native build cache. Run `scripts/build-gstreamer-windows.ps1 -BuildOnly -SdkRoot <sdk> -CacheDirectory <build-cache>` using Visual Studio 2022 with the x64 C++ workload. The source fetcher uses Git for Windows to verify Chromium's FFmpeg commit and tree and to reproduce the corresponding Git archive. The BuildOnly output contains the generated sources and compiler batch. Add the dated notices and rebuild with that same batch. The resulting build receipt binds the two changed source files and the actual DLL and EXE hashes.

```powershell
node scripts/prepare-gstreamer-distribution.js --complete-wasapi-build --build-dir <fresh-build> --sdk-root <sdk> --vc-vars <vcvars64.bat>
node scripts/prepare-gstreamer-distribution.js --extract-crt --redist-exe <locked-vc_redist.x64.exe> --output <new-crt-directory>
```

Use the prepared DLL and extracted CRT from those outputs. The published lock supplies the fixed Microsoft download URL and SHA-256.

```powershell
node scripts/prepare-gstreamer-distribution.js --sdk-root <sdk> --wasapi2 <fresh-build/gstwasapi2.dll> --vc-root <crt-directory> --source-dir <source-cache> --output <new-runtime-directory> --archive-output <path/STILL-GStreamer-1.28.9-Windows-x64-Source.tar>
```

The source asset is a deterministic tar of explicitly listed files. Build logs, local registries, installed application data, and prior acceptance fixtures stay outside the package. The build also produces `still-gstreamer.exe`, which Setup installs with the application under `native/gstreamer/bin/win32-x64`. Publish the source asset with the exact Setup whose installed index records its hash.

The source tarball includes the source files as compiled for the STILL WASAPI2 changes under `still/generated` and the app helper source under `still/native/gstreamer`. The accompanying patch script and distribution preparer recreate them from the unmodified gst-plugins-bad archive and apply the dated notices in the recorded order. From the Cerbero archive, use `config/win64.cbc`, the included recipe versions and patches, and the matching MSVC release configuration to rebuild the vendor components. The GStreamer FFmpeg 7.1 build applies the Cerbero Meson port and its patches. The compiled configuration builds shared and static library forms with the MSVC release CRT and disables nonfree and version 3 features. The GPL option stays disabled by default. Setup ships the shared libraries. Upstream Cerbero documents Windows build prerequisites and its package commands. [Cerbero build instructions](https://gstreamer.freedesktop.org/documentation/installing/building-from-source-using-cerbero.html)
