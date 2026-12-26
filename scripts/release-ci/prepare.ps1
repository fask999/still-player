[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Stage,
  [string]$DownloadCache,
  [string]$SdkRoot,
  [ValidateSet('All','Inputs','Native','Package')][string]$Phase = 'All'
)
$ErrorActionPreference = 'Stop'
if ($env:GH_TOKEN -or $env:GITHUB_TOKEN) { throw 'Do not pass GitHub credentials to the build.' }
if ($env:GITHUB_ACTIONS -and ($DownloadCache -or $SdkRoot)) { throw 'CI requires a fresh pinned toolchain.' }
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$tools = Get-Content -LiteralPath (Join-Path $repo 'installer/release-tools.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$runtime = Get-Content -LiteralPath (Join-Path $repo 'installer/gstreamer-runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$source = Get-Content -LiteralPath (Join-Path $repo 'installer/gstreamer-source.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((& $node --version) -ne "v$($tools.node.version)") { throw 'Use the pinned Node version.' }
$Stage = [IO.Path]::GetFullPath($Stage)
function Get-StillPinnedInput([string]$Name, [string]$Url, [long]$Length, [string]$Hash) {
  if ($Name -cnotmatch '^[a-zA-Z0-9._-]+$' -or $Name -match '^\.' -or $Hash -cnotmatch '^[0-9a-f]{64}$' -or $Length -le 0) { throw 'Invalid tool lock.' }
  $file = Join-Path $Stage $Name
  if (Test-Path -LiteralPath $file) { throw "Duplicate input $Name" }
  if ($DownloadCache) {
    Copy-Item -LiteralPath (Join-Path $DownloadCache $Name) -Destination $file
  } else {
    $urls = @($Url)
    if ($Name -eq 'nsis.zip') {
      $urls += $Url.Replace('downloads.sourceforge.net', 'master.dl.sourceforge.net')
      $urls += $Url.Replace('downloads.sourceforge.net', 'netix.dl.sourceforge.net')
    }
    foreach ($address in $urls) {
      & curl.exe --fail --silent --show-error --location --max-redirs 6 --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 30 --max-time 900 --max-filesize $Length --output $file -- $address
      if ($LASTEXITCODE -eq 0) { break }
    }
    if ($LASTEXITCODE) { throw "Download failed: $Name" }
  }
  if ((Get-Item -LiteralPath $file).Length -ne $Length -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Hash) {
    throw "Input length or hash mismatch: $Name"
  }
  Write-Host "Verified $Name"
  return $file
}

function Expand-StillArchive([string]$Archive, [string]$Target, [string[]]$Members = @()) {
  if (!(Test-Path -LiteralPath $Target)) { New-Item -ItemType Directory -Path $Target | Out-Null }
  & tar.exe -xf $Archive -C $Target @Members
  if ($LASTEXITCODE) { throw "Failed to extract $Archive" }
}

function Initialize-StillInputs {
  if (Test-Path -LiteralPath $Stage) { throw 'Use a fresh build directory.' }
  for ($parent = [IO.Path]::GetDirectoryName($Stage); $parent; $parent = [IO.Path]::GetDirectoryName($parent)) {
    if ((Test-Path -LiteralPath $parent) -and ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Build directory crosses a reparse point.'
    }
  }
  New-Item -ItemType Directory -Path $Stage | Out-Null

  # This pinned source archive is an offline mirror of the 24 upstream tarballs only.
  # Never take a prior installer, helper, WASAPI2 sources or build scripts from it.
  $mirror = $tools.upstreamArchive
  $archive = Get-StillPinnedInput 'upstream.tar' $mirror.url $mirror.bytes $mirror.sha256
  $members = foreach ($entry in $source.upstream) {
    if ($entry.file -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]+$') { throw 'Invalid source entry.' }
    'upstream/' + $entry.file
  }
  Expand-StillArchive $archive $Stage $members
  foreach ($entry in $source.upstream) {
    $file = Join-Path $Stage ('upstream/' + $entry.file)
    if ((Get-Item -LiteralPath $file).Length -ne $entry.size -or (Get-FileHash -LiteralPath $file).Hash -ne $entry.sha256) {
      throw "Unverified source input: $($entry.file)"
    }
  }

  $electron = Get-StillPinnedInput 'electron.zip' $tools.electron.url $tools.electron.bytes $tools.electron.sha256
  Expand-StillArchive $electron (Join-Path $Stage 'electron')
  $nsis = Get-StillPinnedInput 'nsis.zip' $tools.nsis.url $tools.nsis.bytes $tools.nsis.sha256
  Expand-StillArchive $nsis (Join-Path $Stage 'nsis')
  $vc = $runtime.microsoftRuntime
  $null = Get-StillPinnedInput $vc.installFile $vc.installUrl $vc.size $vc.sha256

  if (!$SdkRoot) {
    $spec = $runtime.sdkInstaller
    $exe = Get-StillPinnedInput $spec.file $spec.url $spec.size $spec.sha256
    $SdkRoot = Join-Path $Stage 'sdk'
    $log = Join-Path $Stage 'sdk-install.log'
    # The installer waits for its extractor. Do not also wait for every descendant
    # of the Visual Studio discovery tools it invokes on a hosted runner.
    Write-Host 'Extracting the portable GStreamer SDK'
    $sdkInstall = Start-Process -FilePath $exe -ArgumentList @('/PORTABLE=1','/CURRENTUSER','/SP-','/VERYSILENT',
      '/SUPPRESSMSGBOXES','/NOCLOSEAPPLICATIONS','/NORESTARTAPPLICATIONS','/NORESTART','/TYPE=devel',
      ('/DIR="' + $SdkRoot + '"'), ('/LOG="' + $log + '"')) -PassThru -WindowStyle Hidden
    try {
      $null = $sdkInstall.Handle
      for ($i = 1; !$sdkInstall.WaitForExit(30000); $i++) {
        $last = if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Encoding UTF8 -Tail 1 } else { 'Waiting for Setup log' }
        Write-Host "SDK extraction after $($i * 30)s - $last"
        if ($i -ge 12) {
          if (!$sdkInstall.HasExited) { $sdkInstall.Kill() }
          throw 'Portable SDK extraction timed out.'
        }
      }
      if ($sdkInstall.ExitCode -ne 0) {
        if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Encoding UTF8 -Tail 8 | Write-Host }
        throw "Portable SDK extraction failed with $($sdkInstall.ExitCode)."
      }
    } finally { $sdkInstall.Dispose() }
    Write-Host 'Finished portable SDK extraction'
  }
}

function Build-StillNative {
  $cache = Join-Path $Stage 'cache'
  New-Item -ItemType Directory -Path $cache | Out-Null
  Copy-Item -LiteralPath (Join-Path $Stage "upstream/gst-plugins-bad-$($source.version).tar.xz") -Destination $cache
  Write-Host 'Compiling the native helper and WASAPI2 plugin'
  & (Join-Path $repo 'scripts/build-gstreamer-windows.ps1') -SdkRoot $SdkRoot -CacheDirectory $cache -VcVars $vcvars -BuildOnly -TestHealth
  $built = @(Get-ChildItem -LiteralPath $cache -Directory -Filter 'build-*')
  if ($built.Count -ne 1 -or $built[0].Parent.FullName -ne $cache -or ($built[0].Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected one isolated native build.'
  }
  $destination = Join-Path $Stage 'build'
  [IO.Directory]::Move($built[0].FullName, $destination)
}

if ($Phase -in 'All','Inputs') { Initialize-StillInputs }
if ($Phase -eq 'Inputs') { return }
if (!$SdkRoot) { $SdkRoot = Join-Path $Stage 'sdk' }
$SdkRoot = (Resolve-Path -LiteralPath $SdkRoot).Path
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -or !$vs) { throw 'Install the x64 Visual C++ workload.' }
$vcvars = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
if ($Phase -in 'All','Native') { Build-StillNative }
if ($Phase -eq 'Native') { return }
& $node (Join-Path $PSScriptRoot 'build.js') $Stage $SdkRoot $vcvars
if ($LASTEXITCODE) { throw "Candidate verification failed with exit $LASTEXITCODE" }
