[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$SdkRoot,
    [Parameter(Mandatory)][string]$VcVars,
    [Parameter(Mandatory)][string]$RuntimeRoot,
    [Parameter(Mandatory)][string]$WorkDirectory,
    [string]$AppRoot,
    [Parameter(Mandatory)][string]$CorpusRoot,
    [switch]$CompileOnly
)

$ErrorActionPreference = 'Stop'
if (!$AppRoot) { $AppRoot = Join-Path $PSScriptRoot '../../..' }
$sdk = (Resolve-Path -LiteralPath $SdkRoot).Path
$vc = (Resolve-Path -LiteralPath $VcVars).Path
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$app = (Resolve-Path -LiteralPath $AppRoot).Path
$corpusInputs = @()
if (!$CompileOnly) {
    $corpus = (Resolve-Path -LiteralPath $CorpusRoot).Path
    $manifestPath = Join-Path $corpus 'manifest.json'
    $manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
    $corpusInputs += $manifestPath
    foreach ($id in @('silence-dsf', 'silence-dff', 'silence-dop-wav', 'silence-dop-24in32', 'silence-dop-flac')) {
        $entry = $manifest.files.$id
        $path = Join-Path $corpus $entry.path
        if ((Get-Item -LiteralPath $path).Length -ne $entry.size -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $entry.sha256) {
            throw "The fixed corpus file $id failed size or SHA-256 verification."
        }
        $corpusInputs += $path
    }
}
if (Test-Path -LiteralPath $WorkDirectory) {
    throw 'Specify a new isolated directory for this build and its evidence.'
}
$work = (New-Item -ItemType Directory -Path $WorkDirectory).FullName
$relativePaths = @(
    'native/gstreamer/still-dsd-win.cpp',
    'native/gstreamer/still-dsd-win.h',
    'native/gstreamer/still-dop-guard.c',
    'native/gstreamer/still-dop-guard.h'
)
if (!$CompileOnly) { $relativePaths += 'tests/fixtures/still-dsd-contract.cpp' }
foreach ($relative in $relativePaths) {
    $target = Join-Path $work $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $app $relative) -Destination $target
}

@'
@echo off
setlocal
call "%STILL_DSD_CONTRACT_VC%" || exit /b 1
set GST_INC="/I%STILL_DSD_CONTRACT_SDK%\include\gstreamer-1.0" "/I%STILL_DSD_CONTRACT_SDK%\include\glib-2.0" "/I%STILL_DSD_CONTRACT_SDK%\lib\glib-2.0\include"
set GST_LIB=gstreamer-1.0.lib gstbase-1.0.lib gstaudio-1.0.lib gstapp-1.0.lib gobject-2.0.lib glib-2.0.lib
set WIN_LIB=ole32.lib uuid.lib advapi32.lib user32.lib
set COMMON=/nologo /W4 /WX /utf-8 /O2 /MD /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00
set CPP=%COMMON% /TP /std:c++17 /EHsc
cl %CPP% /c native\gstreamer\still-dsd-win.cpp || exit /b 1
cl %COMMON% /TC /std:c11 %GST_INC% /c native\gstreamer\still-dop-guard.c || exit /b 1
if not exist tests\fixtures\still-dsd-contract.cpp exit /b 0
cl %CPP% %GST_INC% /DSTILL_DSD_LINK_ONLY /c tests\fixtures\still-dsd-contract.cpp /Fo:still-dsd-link.obj || exit /b 1
link /nologo /out:still-dsd-link.exe still-dsd-link.obj still-dsd-win.obj still-dop-guard.obj "/LIBPATH:%STILL_DSD_CONTRACT_SDK%\lib" %GST_LIB% %WIN_LIB% || exit /b 1
cl %CPP% %GST_INC% /DSTILL_DSD_CONTRACT /c tests\fixtures\still-dsd-contract.cpp || exit /b 1
link /nologo /out:still-dsd-contract.exe still-dsd-contract.obj still-dop-guard.obj "/LIBPATH:%STILL_DSD_CONTRACT_SDK%\lib" %GST_LIB% %WIN_LIB% || exit /b 1
dumpbin /DEPENDENTS still-dsd-link.exe > linked-dependencies.txt
'@ | Set-Content -LiteralPath (Join-Path $work 'compile.cmd') -Encoding ASCII

function Invoke-ContractProcess([string]$Executable, [string]$Arguments, [string]$LogName) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Executable
    $info.Arguments = $Arguments
    $info.WorkingDirectory = $work
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($info)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(60000)) {
            $process.Kill()
            $process.WaitForExit()
            throw "Timed out after 60 seconds. See $work."
        }
        return $process.ExitCode
    } finally {
        $encoding = [Text.UTF8Encoding]::new($false)
        [IO.File]::WriteAllText((Join-Path $work "$LogName.log"), $output.GetAwaiter().GetResult(), $encoding)
        [IO.File]::WriteAllText((Join-Path $work "$LogName-errors.log"), $errors.GetAwaiter().GetResult(), $encoding)
        $process.Dispose()
    }
}

$plugins = Join-Path $runtime 'lib/gstreamer-1.0'
$settings = @{
    STILL_DSD_CONTRACT_VC = $vc
    STILL_DSD_CONTRACT_SDK = $sdk
    STILL_DSD_CONTRACT_RUNTIME = $runtime
    STILL_DSD_CONTRACT_CORPUS = $corpus
    Path = (Join-Path $runtime 'bin') + ';' + $env:Path
    GST_REGISTRY = Join-Path $work 'registry.bin'
    GST_PLUGIN_SCANNER = Join-Path $runtime 'libexec/gstreamer-1.0/gst-plugin-scanner.exe'
    GST_PLUGIN_PATH = ''
    GST_PLUGIN_PATH_1_0 = ''
    GST_PLUGIN_SYSTEM_PATH = $plugins
    GST_PLUGIN_SYSTEM_PATH_1_0 = $plugins
    GST_DEBUG_NO_COLOR = '1'
}
$old = @{}
$hashes = Join-Path $work 'sha256.txt'
$exitCodes = Join-Path $work 'exit-codes.txt'
try {
    foreach ($key in $settings.Keys) {
        $old[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $settings[$key], 'Process')
    }
    "PowerShell $($PSVersionTable.PSVersion)" | Set-Content -LiteralPath $exitCodes -Encoding ASCII
    $exit = Invoke-ContractProcess $env:ComSpec '/d /c compile.cmd' 'build'
    "build exit $exit" | Add-Content -LiteralPath $exitCodes -Encoding ASCII
    if ($exit) { throw "MSVC build exited $exit. See $work." }
    if (!$CompileOnly) {
        foreach ($name in @('still-dsd-link', 'still-dsd-contract')) {
            $exit = Invoke-ContractProcess (Join-Path $work "$name.exe") '' $name
            "$name exit $exit" | Add-Content -LiteralPath $exitCodes -Encoding ASCII
            if ($exit) { throw "$name exited $exit. See $work." }
            Get-Content -LiteralPath (Join-Path $work "$name.log")
        }
    }
} finally {
    $files = @($MyInvocation.MyCommand.Path, (Join-Path $runtime 'bin/gstreamer-1.0-0.dll'))
    $files += $corpusInputs
    $files += Get-ChildItem -LiteralPath $work -File -Recurse |
        Where-Object Name -NotIn @('sha256.txt', 'registry.bin') |
        Select-Object -ExpandProperty FullName
    foreach ($entry in Get-FileHash -LiteralPath $files -Algorithm SHA256) {
        "$($entry.Hash)  $($entry.Path)" | Add-Content -LiteralPath $hashes -Encoding UTF8
    }
    foreach ($key in $old.Keys) {
        [Environment]::SetEnvironmentVariable($key, $old[$key], 'Process')
    }
    Write-Host "Offline DSD evidence directory $work"
}
