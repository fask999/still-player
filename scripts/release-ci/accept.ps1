[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Bundle,
  [Parameter(Mandatory)][string]$Commit,
  [Parameter(Mandatory)][long]$ArtifactId,
  [Parameter(Mandatory)][string]$ArtifactDigest,
  [Parameter(Mandatory)][string]$ProofDirectory
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:STILL_RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or $env:GITHUB_SHA -ne $Commit -or
    $Commit -cnotmatch '^[a-f0-9]{40}$' -or $ArtifactId -lt 1 -or $ArtifactDigest -cnotmatch '^[a-f0-9]{64}$') {
  throw 'This test requires the disposable GitHub-hosted Windows x64 acceptance job.'
}
$bundleRoot = (Resolve-Path -LiteralPath $Bundle).Path
$tempRoot = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path
$proofRoot = [IO.Path]::GetFullPath($ProofDirectory)
if (!$proofRoot.StartsWith($tempRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $proofRoot)) {
  throw 'Choose a fresh proof directory in RUNNER_TEMP.'
}
$work = Join-Path $tempRoot ('still-accept-' + [Guid]::NewGuid().ToString('N'))
$target = Join-Path $work 'Program with spaces'
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'STILL'
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\STILL'
$data = Join-Path $env:LOCALAPPDATA 'STILL'
foreach ($name in @($work, $reg, $data, $startMenu)) {
  if (Test-Path -LiteralPath $name) { throw 'The acceptance runner already has STILL state.' }
}
$release = $bundleRoot
$metaPath = Join-Path $release 'RELEASE-INFO.json'
$meta = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../../package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -cnotmatch '^\d+\.\d+\.\d+$' -or $meta.version -cne $version) { throw 'Version mismatch.' }
$setupName = "STILL-$version-Setup-x64.exe"
$setup = Join-Path $release $setupName
$buildPath = Join-Path $release 'BUILD-INFO.json'
$build = Get-Content -LiteralPath $buildPath -Raw -Encoding UTF8 | ConvertFrom-Json

function Get-Sha([string]$File) {(Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLowerInvariant()}
$setupHash = Get-Sha $setup
if ($meta.runId -cne $env:GITHUB_RUN_ID -or $meta.attempt -cne $env:GITHUB_RUN_ATTEMPT -or
    $meta.commit -cne $Commit -or $build.gitCommit -cne $Commit -or $build.gitDirty -ne $false -or
    $meta.assets.$setupName.sha256 -cne $setupHash -or $meta.assets.$setupName.bytes -ne (Get-Item -LiteralPath $setup).Length -or
    $meta.build.sha256 -cne (Get-Sha $buildPath)) {
  throw 'Setup bytes or bundle origin differ from the same-attempt artifact.'
}
New-Item -ItemType Directory -Path $work,$proofRoot,$data | Out-Null
$sentinel = Join-Path $data 'acceptance-preserve.txt'
[IO.File]::WriteAllText($sentinel,'synthetic retained user datum')
$before = Get-Sha $sentinel
function Invoke-Wait([string]$Executable, [string]$Arguments) {
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $Executable
  $start.Arguments = $Arguments
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  $process = [Diagnostics.Process]::Start($start)
  if (!$process.WaitForExit(180000)) { $process.Kill($true); throw 'Setup or uninstaller timed out.' }
  $process.ExitCode
}
$install = Invoke-Wait $setup ('/S /D=' + $target)
if ($install -ne 0) { throw "Actual Setup exited $install." }
$record = Get-ItemProperty -LiteralPath $reg
$uninstaller = Join-Path $target 'Uninstall.exe'
$receipt = Join-Path $target 'INSTALL-RECEIPT.ini'
$quiet = '"' + $uninstaller + '" /S'
if ($record.DisplayVersion -cne $version -or $record.InstallLocation -cne $target -or $record.QuietUninstallString -cne $quiet -or
    $record.StillBuildId -cne $meta.installBuildId -or !$record.StillReceiptId) { throw 'Actual per-user registration does not bind the installation.' }
$receiptText = Get-Content -LiteralPath $receipt -Raw
if (!$receiptText.Contains($record.StillReceiptId) -or !$receiptText.Contains($record.StillBuildId) -or !$receiptText.Contains($target)) {
  throw 'Installation receipt differs from the actual registration.'
}
$receiptHash = Get-Sha $receipt
$links = @('STILL.lnk','Uninstall STILL.lnk')
$ws = New-Object -ComObject WScript.Shell
foreach ($link in $links) {
  $file = Join-Path $startMenu $link
  if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing Start menu shortcut $link." }
  $expected = if ($link -eq 'STILL.lnk') { Join-Path $target 'Still.exe' } else { $uninstaller }
  if ($ws.CreateShortcut($file).TargetPath -cne $expected) { throw "Shortcut $link target drifted." }
}
$files = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
foreach ($item in $build.files.PSObject.Properties) { $files.Add($item.Name,$item.Value.sha256) }
$files.Add('BUILD-INFO.json',(Get-Sha $buildPath))
$checksum = [Text.Encoding]::ASCII.GetBytes((Get-Sha $buildPath) + "  BUILD-INFO.json`n")
$files.Add('BUILD-INFO.sha256',[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($checksum)).ToLowerInvariant())
$observed = @(Get-ChildItem -LiteralPath $target -Recurse -Force -File)
if ($observed.Count -ne $files.Count + 2) { throw 'Installed file namespace differs.' }
foreach ($item in $observed) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected installed reparse point.' }
  $relative = $item.FullName.Substring($target.Length + 1).Replace('\','/')
  if ($relative -cin @('INSTALL-RECEIPT.ini','Uninstall.exe')) { continue }
  if (!$files.ContainsKey($relative) -or $files[$relative] -cne (Get-Sha $item.FullName)) { throw "Installed byte mismatch for $relative." }
}
$again = Invoke-Wait $setup ('/S /D=' + $target)
if ($again -ne 22 -or (Get-Sha $receipt) -cne $receiptHash) { throw 'Registered repeat install did not fail closed.' }
$unknown = Join-Path $target 'acceptance-unknown.txt'
[IO.File]::WriteAllText($unknown,'synthetic unknown program directory entry')
$unknownHash = Get-Sha $unknown
$remove = Invoke-Wait $uninstaller '/S'
for ($i=0; $i -lt 150 -and ((Test-Path -LiteralPath $reg) -or (Test-Path -LiteralPath $uninstaller)); $i++) {Start-Sleep -Milliseconds 200}
$left = @(Get-ChildItem -LiteralPath $target -Force -Recurse -File)
if ($remove -ne 0 -or (Test-Path -LiteralPath $reg) -or (Test-Path -LiteralPath $startMenu) -or $left.Count -ne 1 -or
    $left[0].FullName -cne $unknown -or (Get-Sha $sentinel) -cne $before -or (Get-Sha $unknown) -cne $unknownHash) {
  throw 'Real uninstall failed to preserve the application/data boundary.'
}
$proof = [ordered]@{
  schemaVersion=1; result='passed'; platform='win32-x64'; scope='disposable GitHub-hosted VM current-user Setup and rollback';
  commit=$Commit; runId=[long]$env:GITHUB_RUN_ID; runAttempt=[int]$env:GITHUB_RUN_ATTEMPT; artifactId=$ArtifactId;
  artifactDigest=('sha256:' + $ArtifactDigest); setupSha256=$setupHash; setupBytes=(Get-Item -LiteralPath $setup).Length;
  releaseInfoSha256=(Get-Sha $metaPath); verifiedInstalledFiles=$files.Count; setupExit=$install; registeredRepeatExit=$again;
  uninstallExit=$remove; registrationRemoved=$true; shortcutsRemoved=$true; receiptSha256=$receiptHash;
  unknownSha256Before=$unknownHash; unknownSha256After=(Get-Sha $unknown); dataSha256Before=$before; dataSha256After=(Get-Sha $sentinel);
  applicationPlayback='separate offline desktop acceptance'
}
$proof | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $proofRoot 'setup-acceptance.json') -Encoding utf8NoBOM
Write-Output ($proof | ConvertTo-Json -Compress)
