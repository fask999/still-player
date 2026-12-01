[CmdletBinding()]
param([Parameter(Mandatory)][string]$StageRoot)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = Split-Path -Parent $PSScriptRoot
$node = $env:STILL_RELEASE_NODE
if (!$node -or !(Test-Path -LiteralPath $node -PathType Leaf) -or $env:GH_TOKEN) {
  throw 'Use the pinned Windows x64 Node path and read-only build environment.'
}
$lock = Get-Content -LiteralPath (Join-Path $repo 'installer/gstreamer-runtime.json') -Raw | ConvertFrom-Json
$source = Get-Content -LiteralPath (Join-Path $repo 'installer/gstreamer-source.json') -Raw | ConvertFrom-Json
$stage = [IO.Path]::GetFullPath($StageRoot)
for ($cursor = $stage; $cursor; $cursor = [IO.Path]::GetDirectoryName($cursor)) {
  if ((Test-Path -LiteralPath $cursor) -and (Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'GStreamer staging cannot cross a reparse point.'
  }
}
if (Test-Path -LiteralPath $stage) { throw 'Choose a fresh GStreamer build stage.' }
New-Item -ItemType Directory -Path $stage | Out-Null
$downloads = Join-Path $stage 'upstream'
$cache = Join-Path $stage 'cache'
New-Item -ItemType Directory -Path $cache | Out-Null
$verifier = Join-Path $repo 'scripts/prepare-gstreamer-distribution.js'
function Invoke-Node([string[]]$Arguments) {
  & $node $verifier @Arguments
  if ($LASTEXITCODE -ne 0) { throw "GStreamer preparation command failed with $LASTEXITCODE." }
}
function Get-PinnedFile([string]$Url, [string]$File, [long]$Bytes, [string]$Hash, [string]$HostName) {
  $uri = [Uri]$Url
  if ($uri.Scheme -ne 'https' -or $uri.Host -ne $HostName -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
    throw 'Invalid fixed SDK/CRT download URL.'
  }
  if (Test-Path -LiteralPath $File) { throw 'Download target already exists.' }
  & curl.exe --fail --silent --show-error --proto '=https' --max-time 600 --max-filesize $Bytes --output $File -- $Url
  if ($LASTEXITCODE -ne 0 -or (Get-Item -LiteralPath $File).Length -ne $Bytes -or
      (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Hash) { throw 'Locked SDK/CRT download differs.' }
}
Invoke-Node @('--fetch', $downloads)
$bad = Join-Path $downloads 'gst-plugins-bad-1.28.9.tar.xz'
Copy-Item -LiteralPath $bad -Destination $cache
$sdk = Join-Path $stage 'sdk'
$sdkExe = Join-Path $stage $lock.sdkInstaller.file
Get-PinnedFile $lock.sdkInstaller.url $sdkExe $lock.sdkInstaller.size $lock.sdkInstaller.sha256 'origin.gstreamer.freedesktop.org'
$installSdk = Start-Process -FilePath $sdkExe -ArgumentList @('/PORTABLE=1','/CURRENTUSER','/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/TYPE=devel',
  ('/DIR="' + $sdk + '"'), ('/LOG="' + (Join-Path $stage 'sdk-install.log') + '"')) -Wait -PassThru -WindowStyle Hidden
if ($installSdk.ExitCode -ne 0) { throw "Official portable GStreamer SDK extraction exited $($installSdk.ExitCode)." }
$redist = Join-Path $stage $lock.microsoftRuntime.installFile
Get-PinnedFile $lock.microsoftRuntime.installUrl $redist $lock.microsoftRuntime.size $lock.microsoftRuntime.sha256 'download.visualstudio.microsoft.com'
$crt = Join-Path $stage 'crt'
Invoke-Node @('--extract-crt','--redist-exe',$redist,'--output',$crt)
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or !$vs) { throw 'The runner lacks Visual Studio x64 C++ Build Tools.' }
$vc = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
& (Join-Path $PSScriptRoot 'build-gstreamer-windows.ps1') -BuildOnly -SdkRoot $sdk -CacheDirectory $cache -VcVars $vc
$built = @(Get-ChildItem -LiteralPath $cache -Directory -Filter 'build-*')
if ($built.Count -ne 1) { throw 'Expected exactly one new BuildOnly output.' }
$build = Join-Path $stage 'build'
Move-Item -LiteralPath $built[0].FullName -Destination $build
$helper = Join-Path $build 'still-gstreamer.exe'
$plugin = Join-Path $build 'gstwasapi2.dll'
$first = [ordered]@{helperSha256=(Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash.ToLowerInvariant(); pluginSha256=(Get-FileHash -LiteralPath $plugin -Algorithm SHA256).Hash.ToLowerInvariant()}
$first | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $stage 'BuildOnly.json') -Encoding utf8NoBOM
Invoke-Node @('--complete-wasapi-build','--build-dir',$build,'--sdk-root',$sdk,'--vc-vars',$vc)
$archive = Join-Path $stage $source.archiveName
$runtime = Join-Path $stage 'runtime'
Invoke-Node @('--sdk-root',$sdk,'--wasapi2',$plugin,'--source-dir',$downloads,'--vc-root',$crt,'--archive-output',$archive,'--output',$runtime)
& (Join-Path $repo 'tests/hifi-native.ps1') -BuildDirectory $build -SdkRoot $sdk -RuntimeRoot $runtime -VcVars $vc -WorkDirectory (Join-Path $stage 'contracts')

& $node (Join-Path $PSScriptRoot 'prepare-release-tools-native-proof.js') (Join-Path $stage 'BuildOnly.json') (Join-Path $stage 'contracts') $build
if ($LASTEXITCODE -ne 0) { throw 'Could not bind completed native contract evidence.' }
