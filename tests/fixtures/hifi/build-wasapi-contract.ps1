[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BuildDirectory,
    [Parameter(Mandatory)][string]$SdkRoot,
    [Parameter(Mandatory)][string]$VcVars,
    [Parameter(Mandatory)][string]$WorkDirectory,
    [Parameter(Mandatory)][string]$CorpusManifest
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath (Join-Path $BuildDirectory 'gst-plugins-bad-1.28.9/sys/wasapi2')).Path
$build = (Resolve-Path -LiteralPath $BuildDirectory).Path
$sdk = (Resolve-Path -LiteralPath $SdkRoot).Path
$vc = (Resolve-Path -LiteralPath $VcVars).Path
$manifest = (Resolve-Path -LiteralPath $CorpusManifest).Path
$fixture = Join-Path $PSScriptRoot 'wasapi-p0-contract.cpp'
$work = (New-Item -ItemType Directory -Path $WorkDirectory).FullName
$cpp = [IO.File]::ReadAllText((Join-Path $source 'gstwasapi2rbuf.cpp')).Replace("`r`n", "`n")
$enumeration = '  /* Initialize background thread on class init */' + "`n" + '  Wasapi2DeviceManager::GetInstance ();'
$join = '  auto cmd = std::make_shared < CommandData > (CommandType::Shutdown);' + "`n" +
    '  gst_wasapi2_rbuf_push_command (self, cmd);' + "`n`n" + '  g_thread_join (priv->thread);'
foreach ($needle in @($enumeration, $join)) {
    if ($cpp.IndexOf($needle) -lt 0 -or $cpp.IndexOf($needle) -ne $cpp.LastIndexOf($needle)) {
        throw 'The generated rbuf no longer matches the two offline thread isolation points.'
    }
}
$cpp = $cpp.Replace($enumeration, '  /* The offline fixture supplies its own COM objects. */')
$cpp = $cpp.Replace($join, '  /* The offline fixture never creates an I/O worker. */')
$generated = Join-Path $work 'generated-offline-rbuf.inc'
[IO.File]::WriteAllText($generated, $cpp, [Text.UTF8Encoding]::new($false))

$batch = Join-Path $work 'compile-contract.cmd'
@'
@echo off
setlocal
call "%STILL_P0_CONTRACT_VC%" || exit /b 1
set GST_INCLUDES="/I%STILL_P0_CONTRACT_SDK%\include\gstreamer-1.0" "/I%STILL_P0_CONTRACT_SDK%\include\glib-2.0" "/I%STILL_P0_CONTRACT_SDK%\lib\glib-2.0\include"
cl /nologo /TP /std:c++14 /utf-8 /W4 /WX /wd4100 /wd4244 /wd4456 /wd4457 /O2 /MD /EHsc /DHAVE_CONFIG_H /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00 /DNTDDI_VERSION=WDK_NTDDI_VERSION %GST_INCLUDES% "/I%STILL_P0_CONTRACT_SOURCE%" /I. "%STILL_P0_CONTRACT_CPP%" /Fe:wasapi-p0-contract.exe /link "%STILL_P0_CONTRACT_BUILD%\gstwasapi2activator.obj" "%STILL_P0_CONTRACT_BUILD%\gstwasapi2util.obj" "/LIBPATH:%STILL_P0_CONTRACT_SDK%\lib" gstreamer-1.0.lib gstaudio-1.0.lib gstbase-1.0.lib gobject-2.0.lib glib-2.0.lib ole32.lib uuid.lib mmdevapi.lib avrt.lib winmm.lib
'@ | Set-Content -LiteralPath $batch -Encoding ASCII

function Invoke-ContractProcess(
    [string]$Executable, [string]$CommandLine, [string]$OutputPath, [string]$ErrorPath
) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Executable
    $info.Arguments = $CommandLine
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
        $process.WaitForExit()
        [IO.File]::WriteAllText($OutputPath, $output.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($ErrorPath, $errors.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
        return $process.ExitCode
    } finally {
        $process.Dispose()
    }
}

$settings = @{
    STILL_P0_CONTRACT_VC = $vc
    STILL_P0_CONTRACT_SDK = $sdk
    STILL_P0_CONTRACT_SOURCE = $source
    STILL_P0_CONTRACT_CPP = $fixture
    STILL_P0_CONTRACT_BUILD = $build
    Path = (Join-Path $sdk 'bin') + ';' + $env:Path
    GST_REGISTRY = Join-Path $work 'registry.bin'
    GST_REGISTRY_DISABLE = 'yes'
    GST_PLUGIN_PATH = ''
    GST_PLUGIN_PATH_1_0 = ''
    GST_PLUGIN_SYSTEM_PATH = ''
    GST_PLUGIN_SYSTEM_PATH_1_0 = ''
    GST_DEBUG_NO_COLOR = '1'
    GST_DEBUG = 'wasapi2ringbuffer:6'
    STILL_WASAPI_DIAGNOSTIC = $null
    STILL_WASAPI_CAPTURE_ENDPOINT = $null
    STILL_WASAPI_CAPTURE_DIR = $null
    STILL_WASAPI_FORCE_PUSH = $null
}
$previous = @{}
Push-Location -LiteralPath $work
try {
    foreach ($key in $settings.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $settings[$key], 'Process')
    }
    $compileLog = Join-Path $work 'build.log'
    $compileErr = Join-Path $work 'build-errors.log'
    $compileExit = Invoke-ContractProcess $env:ComSpec '/d /c compile-contract.cmd' $compileLog $compileErr
    "PowerShell $($PSVersionTable.PSVersion); compile exit $compileExit" |
        Set-Content -LiteralPath 'exit-codes.txt' -Encoding ASCII
    if ($compileExit -ne 0) { throw "COM contract compiler exit $compileExit. See $compileLog and $compileErr." }

    $binary = Join-Path $work 'wasapi-p0-contract.exe'
    $hashPaths = @($binary, $manifest, $fixture, $generated,
        (Join-Path $build 'gstwasapi2.dll'),
        (Join-Path $source 'gstwasapi2rbuf.cpp'),
        (Join-Path $source 'gstwasapi2sink.cpp'),
        (Join-Path $source 'still-wasapi-exclusive.hpp'),
        (Join-Path $source 'still-wasapi-capture.hpp'),
        (Join-Path $build 'gstwasapi2activator.obj'),
        (Join-Path $build 'gstwasapi2util.obj'))
    $hashLines = foreach ($path in $hashPaths) {
        $entry = Get-FileHash -LiteralPath $path -Algorithm SHA256
        "$($entry.Hash)  $($entry.Path)"
    }
    $hashLines | Set-Content -LiteralPath 'sha256.txt' -Encoding UTF8
    $contractArgs = '--corpus "' + $manifest + '"'
    $contractExit = Invoke-ContractProcess $binary $contractArgs (Join-Path $work 'contract.log') (Join-Path $work 'diagnostics.log')
    "contract exit $contractExit" | Add-Content -LiteralPath 'exit-codes.txt' -Encoding ASCII
    if ($contractExit -ne 0) { throw "Offline COM contract exit $contractExit. See $work." }
    Get-Content -LiteralPath 'contract.log'
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
    }
    Pop-Location
}
