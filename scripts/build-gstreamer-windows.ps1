[CmdletBinding()]
param(
  [string]$SdkRoot = $env:STILL_GSTREAMER_SDK,
  [string]$CacheDirectory = (Join-Path $env:LOCALAPPDATA 'STILL-build/gstreamer-1.28.9'),
  [string]$VcVars = $env:STILL_MSVC_VCVARS,
  [switch]$BuildOnly,
  [switch]$TestHealth
)

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $appRoot 'native/gstreamer'
$helper = Join-Path $source 'bin/win32-x64'
$runtime = Join-Path (Split-Path -Parent $appRoot) 'gstreamer/win32-x64'
$upstreamBase = 'https://gstreamer.freedesktop.org/pkg/windows/1.28.9/msvc'
$upstreamFile = 'gstreamer-1.0-msvc-x86_64-1.28.9.exe'
$upstreamHash = 'CE4008705E8C6FE92803535B82FB3D6551E183F438E6EF26682AC4D0ACA61076'
$cache = (New-Item -ItemType Directory -Force -Path $CacheDirectory).FullName

if (!$VcVars) {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  if (!(Test-Path -LiteralPath $vswhere -PathType Leaf)) {throw 'Install the x64 C++ workload from Visual Studio 2022 Build Tools.'}
  $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if (!$vs) {throw 'The Visual Studio 2022 x64 C++ toolchain was not found.'}
  $VcVars = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
}
if (!(Test-Path -LiteralPath $VcVars -PathType Leaf)) {throw 'vcvars64.bat was not found.'}

if (!$SdkRoot) {
  $SdkRoot = Join-Path $cache 'sdk'
  $sdkStamp = Join-Path $SdkRoot '.still-sdk-1.28.9.complete'
  if (!(Test-Path -LiteralPath $sdkStamp -PathType Leaf) -or !(Test-Path -LiteralPath (Join-Path $SdkRoot 'lib/gstreamer-1.0.lib') -PathType Leaf)) {
    $installer = Join-Path $cache $upstreamFile
    if (!(Test-Path -LiteralPath $installer -PathType Leaf) -or (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $upstreamHash) {
      $partial = "$installer.partial"
      & curl.exe -fsSL --retry 2 --connect-timeout 30 -o $partial "$upstreamBase/$upstreamFile"
      if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $upstreamHash) {throw 'GStreamer download hash mismatch or download failure.'}
      Move-Item -LiteralPath $partial -Destination $installer -Force
    }
    $setupLog = Join-Path $cache 'setup.log'
    $setupArguments = @('/PORTABLE=1', '/CURRENTUSER', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/TYPE=devel',
      ('/DIR="' + $SdkRoot + '"'), ('/LOG="' + $setupLog + '"'))
    $setup = Start-Process -FilePath $installer -ArgumentList $setupArguments -Wait -PassThru -WindowStyle Hidden
    if ($setup.ExitCode -ne 0) {throw "Portable GStreamer installation failed. See $setupLog."}
    Set-Content -LiteralPath $sdkStamp -Value '1.28.9' -Encoding ASCII
  }
}
$SdkRoot = (Resolve-Path -LiteralPath $SdkRoot).Path
foreach ($item in @('include/gstreamer-1.0/gst/gst.h','lib/gstreamer-1.0.lib','bin/gstreamer-1.0-0.dll',
    'lib/gstreamer-1.0/gstwasapi.dll','lib/gstreamer-1.0/gstwasapi2.dll','libexec/gstreamer-1.0/gst-plugin-scanner.exe','share/licenses')) {
  if (!(Test-Path -LiteralPath (Join-Path $SdkRoot $item))) {throw "The official MSVC x64 development SDK is incomplete. Missing $item."}
}

$build = (New-Item -ItemType Directory -Force -Path (Join-Path $cache "build-$PID")).FullName
& (Join-Path $PSScriptRoot 'prepare-gstreamer-wasapi2.ps1') -CacheDirectory $cache -BuildDirectory $build
$batch = Join-Path $build 'compile.cmd'
@'
@echo off
setlocal
call "%STILL_GST_MSVC_BUILD%" || exit /b 1
set GST_INCLUDES="/I%STILL_GST_SDK_BUILD%\include\gstreamer-1.0" "/I%STILL_GST_SDK_BUILD%\include\glib-2.0" "/I%STILL_GST_SDK_BUILD%\lib\glib-2.0\include"
set GST_LIBS=gstreamer-1.0.lib gstaudio-1.0.lib gstbase-1.0.lib gobject-2.0.lib glib-2.0.lib ole32.lib uuid.lib
set WASAPI2=gst-plugins-bad-1.28.9\sys\wasapi2
cl /nologo /c /TC /std:c11 /utf-8 /W4 /WX /O2 /MD /D_CRT_SECURE_NO_WARNINGS %GST_INCLUDES% "%STILL_GST_SOURCE_BUILD%\still-gstreamer.c" "%STILL_GST_SOURCE_BUILD%\still-spectrum.c" "%STILL_GST_SOURCE_BUILD%\gst-output.c" "%STILL_GST_SOURCE_BUILD%\gst-media-source.c" "%STILL_GST_SOURCE_BUILD%\still-hifi-scan.c" "%STILL_GST_SOURCE_BUILD%\still-pcm-filter.c" "%STILL_GST_SOURCE_BUILD%\still-pcm-processing.c" "%STILL_GST_SOURCE_BUILD%\still-dop-guard.c" "%STILL_GST_SOURCE_BUILD%\still-ab-loop.c"
if errorlevel 1 exit /b 1
cl /nologo /c /TP /std:c++17 /utf-8 /W4 /WX /O2 /MD /EHsc /D_CRT_SECURE_NO_WARNINGS %GST_INCLUDES% "%STILL_GST_SOURCE_BUILD%\still-dsd-win.cpp"
if errorlevel 1 exit /b 1
link /nologo /out:still-gstreamer.exe /MANIFEST:EMBED "/MANIFESTINPUT:%STILL_GST_SOURCE_BUILD%\still-gstreamer.manifest" "/LIBPATH:%STILL_GST_SDK_BUILD%\lib" still-gstreamer.obj still-spectrum.obj gst-output.obj gst-media-source.obj still-hifi-scan.obj still-pcm-filter.obj still-pcm-processing.obj still-dop-guard.obj still-ab-loop.obj still-dsd-win.obj %GST_LIBS% gstapp-1.0.lib winmm.lib advapi32.lib user32.lib
if errorlevel 1 exit /b 1
if not "%STILL_GST_TEST_HEALTH%"=="1" goto plugin
cl /nologo /TP /std:c++14 /utf-8 /W4 /WX /O2 /MD /EHsc %GST_INCLUDES% /I%WASAPI2% "%STILL_GST_SOURCE_BUILD%\test-wasapi-health.cpp" /link "/LIBPATH:%STILL_GST_SDK_BUILD%\lib" %GST_LIBS%
if errorlevel 1 exit /b 1
setlocal
set "PATH=%STILL_GST_SDK_BUILD%\bin;%PATH%"
set "GST_REGISTRY=%CD%\health-registry.bin"
set "GST_PLUGIN_SYSTEM_PATH_1_0=%CD%\no-plugins"
set "GST_PLUGIN_PATH_1_0=%CD%\no-plugins"
.\test-wasapi-health.exe || exit /b 1
endlocal
:plugin
rem Allow the pinned upstream plugin's unused parameters, integer narrowing, and shadowing.
cl /nologo /TP /std:c++14 /utf-8 /W4 /WX /wd4100 /wd4244 /wd4456 /wd4457 /O2 /MD /EHsc /LD /DHAVE_CONFIG_H /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00 /DNTDDI_VERSION=WDK_NTDDI_VERSION %GST_INCLUDES% /I%WASAPI2% %WASAPI2%\*.cpp /Fe:gstwasapi2.dll /link "/LIBPATH:%STILL_GST_SDK_BUILD%\lib" %GST_LIBS% mmdevapi.lib avrt.lib winmm.lib
'@ | Set-Content -LiteralPath $batch -Encoding ASCII
$buildEnvironment = @{
  STILL_GST_MSVC_BUILD = (Resolve-Path -LiteralPath $VcVars).Path
  STILL_GST_SDK_BUILD = $SdkRoot
  STILL_GST_SOURCE_BUILD = $source
  STILL_GST_TEST_HEALTH = [int]$TestHealth.IsPresent
}
$previous = @{}
foreach ($key in $buildEnvironment.Keys) {
  $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
  [Environment]::SetEnvironmentVariable($key, $buildEnvironment[$key], 'Process')
}
Push-Location -LiteralPath $build
try {
  Write-Host "Running MSVC with $VcVars"
  & $env:ComSpec /d /c .\compile.cmd
  if ($LASTEXITCODE -ne 0) {throw "GStreamer Windows compilation failed. Build directory: $build"}
} finally {
  Pop-Location
  foreach ($key in $previous.Keys) {[Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')}
}

if ($BuildOnly) {
  Write-Output "Windows helper: $(Join-Path $build 'still-gstreamer.exe')"
  Write-Output "Private WASAPI2 plugin: $(Join-Path $build 'gstwasapi2.dll')"
  return
}

$runtimeStaging = "$runtime.staging-$PID"
try {
  foreach ($folder in @('bin','lib/gstreamer-1.0','libexec/gstreamer-1.0','share')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $runtimeStaging $folder) | Out-Null
  }
  Get-ChildItem -LiteralPath (Join-Path $SdkRoot 'bin') -File -Filter '*.dll' | Copy-Item -Destination (Join-Path $runtimeStaging 'bin') -Force
  Get-ChildItem -LiteralPath (Join-Path $SdkRoot 'bin') -File -Filter 'gspawn-win*-helper*.exe' | Copy-Item -Destination (Join-Path $runtimeStaging 'bin') -Force
  $pluginDestination = Join-Path $runtimeStaging 'lib/gstreamer-1.0'
  Get-ChildItem -LiteralPath (Join-Path $SdkRoot 'lib/gstreamer-1.0') -File -Filter '*.dll' |
    Where-Object Name -NE 'gstwasapi2.dll' | Copy-Item -Destination $pluginDestination -Force
  Copy-Item -LiteralPath (Join-Path $build 'gstwasapi2.dll') -Destination $pluginDestination -Force
  Copy-Item -LiteralPath (Join-Path $SdkRoot 'libexec/gstreamer-1.0/gst-plugin-scanner.exe') -Destination (Join-Path $runtimeStaging 'libexec/gstreamer-1.0') -Force
  foreach ($folder in @('licenses','gstreamer-1.0')) {
    Copy-Item -LiteralPath (Join-Path $SdkRoot "share/$folder") -Destination (Join-Path $runtimeStaging 'share') -Recurse -Force
  }
  Copy-Item -LiteralPath (Join-Path $SdkRoot 'share/versions.txt') -Destination (Join-Path $runtimeStaging 'share') -Force

  $runtimeBackup = "$runtime.previous-$PID"
  if (Test-Path -LiteralPath $runtime) {
    Move-Item -LiteralPath $runtime -Destination $runtimeBackup -Force
  }
  try {
    Move-Item -LiteralPath $runtimeStaging -Destination $runtime -Force
  } catch {
    if (Test-Path -LiteralPath $runtimeBackup) {
      Move-Item -LiteralPath $runtimeBackup -Destination $runtime -Force
    }
    throw
  }
  if (Test-Path -LiteralPath $runtimeBackup) {
    Remove-Item -LiteralPath $runtimeBackup -Recurse -Force -ErrorAction SilentlyContinue
  }

  New-Item -ItemType Directory -Force -Path $helper | Out-Null
  Copy-Item -LiteralPath (Join-Path $build 'still-gstreamer.exe') -Destination $helper -Force
  Write-Output "Windows helper: $(Join-Path $helper 'still-gstreamer.exe')"
  Write-Output "Private GStreamer runtime: $runtime"
} finally {
  if (Test-Path -LiteralPath $runtimeStaging) {
    Remove-Item -LiteralPath $runtimeStaging -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue
}
