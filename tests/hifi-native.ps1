[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$BuildDirectory,
  [Parameter(Mandatory)][string]$SdkRoot,
  [Parameter(Mandatory)][string]$RuntimeRoot,
  [Parameter(Mandatory)][string]$VcVars,
  [Parameter(Mandatory)][string]$WorkDirectory
)
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$fixture = Join-Path $PSScriptRoot 'fixtures/hifi'
$build = (Resolve-Path -LiteralPath $BuildDirectory).Path
$sdk = (Resolve-Path -LiteralPath $SdkRoot).Path
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$vc = (Resolve-Path -LiteralPath $VcVars).Path
$node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
$helper = Join-Path $build 'still-gstreamer.exe'
$plugin = Join-Path $runtime 'lib/gstreamer-1.0/gstwasapi2.dll'
$gstLaunch = Join-Path $sdk 'bin/gst-launch-1.0.exe'
$gstInspect = Join-Path $sdk 'bin/gst-inspect-1.0.exe'
if (Test-Path -LiteralPath $WorkDirectory) {throw 'Choose a new isolated test directory.'}
$work = (New-Item -ItemType Directory -Path $WorkDirectory).FullName
$corpus = Join-Path $work 'corpus'
$compiler = (New-Item -ItemType Directory -Path (Join-Path $work 'compile')).FullName
$captures = (New-Item -ItemType Directory -Path (Join-Path $work 'pcm-captures')).FullName
if ((Get-FileHash -LiteralPath $plugin).Hash -ne (Get-FileHash -LiteralPath (Join-Path $build 'gstwasapi2.dll')).Hash) {
  throw 'The runtime must contain the WASAPI2 DLL from this BuildOnly output.'
}
$plugins = Split-Path -Parent $plugin
$scanner = Join-Path $runtime 'libexec/gstreamer-1.0/gst-plugin-scanner.exe'
if (!(Test-Path -LiteralPath $scanner -PathType Leaf)) {throw 'The private runtime is missing its scanner.'}
$names = @('Path','TEMP','TMP','TMPDIR','APPDATA','LOCALAPPDATA','NODE_OPTIONS','NODE_PATH')
function Test-IsolatedVariable([string]$Name) {return $Name -in $names -or $Name -match '^(GST_|STILL_)'}
$previous = @{}
foreach ($entry in (Get-ChildItem Env: | Where-Object {Test-IsolatedVariable $_.Name})) {
  $previous[$entry.Name] = $entry.Value
  [Environment]::SetEnvironmentVariable($entry.Name, $null, 'Process')
}
$environment = @{
  Path = ((Join-Path $runtime 'bin'), (Join-Path $env:SystemRoot 'System32'), $env:SystemRoot) -join ';'
  TEMP = $work
  TMP = $work
  TMPDIR = $work
  APPDATA = (New-Item -ItemType Directory -Path (Join-Path $work 'roaming')).FullName
  LOCALAPPDATA = (New-Item -ItemType Directory -Path (Join-Path $work 'local')).FullName
  GST_REGISTRY = Join-Path $work 'registry.bin'
  GST_PLUGIN_PATH = ''
  GST_PLUGIN_PATH_1_0 = ''
  GST_PLUGIN_SYSTEM_PATH = $plugins
  GST_PLUGIN_SYSTEM_PATH_1_0 = $plugins
  GST_PLUGIN_SCANNER = $scanner
  GST_PLUGIN_SCANNER_1_0 = $scanner
  GST_DEBUG_NO_COLOR = '1'
  STILL_HIFI_TEST_SDK = $sdk
  STILL_HIFI_TEST_VC = $vc
  STILL_HIFI_TEST_SRC = Join-Path $app 'native/gstreamer'
  STILL_HIFI_TEST_FIX = $fixture
  STILL_HIFI_TEST_BUILD = $build
  STILL_HIFI_TEST_EXECUTABLE = $helper
  STILL_HIFI_TEST_RUNTIME = $runtime
  STILL_HIFI_TEST_CORPUS = $corpus
  STILL_HIFI_TEST_GST_LAUNCH = $gstLaunch
  STILL_HIFI_TEST_EVIDENCE = $work
  STILL_HIFI_P0_NATIVE = $helper
  STILL_HIFI_P0_EXPECT_ABI = '1'
  STILL_HIFI_P0_CORPUS = Join-Path $corpus 'manifest.json'
  STILL_HIFI_P0_EVIDENCE = $work
  STILL_HIFI_PRODUCT_NATIVE = $helper
  STILL_HIFI_PRODUCT_CORPUS = $corpus
  STILL_HIFI_PRODUCT_DSD_PROTOCOL = Join-Path $compiler 'still-dsd-protocol.exe'
  STILL_HIFI_PRODUCT_EVIDENCE = $work
  STILL_PCM_CONTRACT = Join-Path $compiler 'pcm-contract.exe'
  STILL_PCM_WASAPI_QUANT = Join-Path $compiler 'pcm-quantizer.exe'
  STILL_PCM_GST_LAUNCH = $gstLaunch
  STILL_PCM_CORPUS = $corpus
  STILL_PCM_EVIDENCE_DIR = $captures
}
function Invoke-Check([string]$Label, [string]$Executable, [string[]]$Arguments) {
  & $Executable @Arguments 1> (Join-Path $work "$Label.stdout.log") 2> (Join-Path $work "$Label.stderr.log")
  $status = $LASTEXITCODE
  "$Label $status" | Add-Content -LiteralPath (Join-Path $work 'exit-codes.txt') -Encoding ASCII
  if ($status -ne 0) {throw "$Label exited $status. See $work."}
  Get-Content -LiteralPath (Join-Path $work "$Label.stdout.log") | Select-Object -Last 9
}
try {
  foreach ($entry in $environment.GetEnumerator()) {
    [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
  }
  Invoke-Check 'node-version' $node @('--version')
  Invoke-Check 'gst-version' $gstLaunch @('--version')
  Invoke-Check 'wasapi2-inspect' $gstInspect @('wasapi2sink')
  $inspection = Get-Content -Raw -LiteralPath (Join-Path $work 'wasapi2-inspect.stdout.log')
  foreach ($required in @($plugin, 'still-precision-policy', 'still-source-valid-bits')) {
    if (!$inspection.Contains($required)) {throw "WASAPI2 inspection did not find $required."}
  }
  # Use in-process discovery in the offline fixture cohort. Scanner resolution is checked above.
  $env:GST_REGISTRY_FORK = 'no'
  Invoke-Check 'synthetic-corpus' $node @((Join-Path $fixture 'make-corpus.cjs'), $corpus, $gstLaunch)
  $wasapiOptions = @{BuildDirectory=$build; SdkRoot=$sdk; VcVars=$vc;
    WorkDirectory=(Join-Path $work 'wasapi'); CorpusManifest=(Join-Path $corpus 'manifest.json')}
  & (Join-Path $fixture 'build-wasapi-contract.ps1') @wasapiOptions
  $dsdOptions = @{SdkRoot=$sdk; VcVars=$vc; RuntimeRoot=$runtime; WorkDirectory=(Join-Path $work 'dsd');
    AppRoot=$app; CorpusRoot=$corpus}
  & (Join-Path $fixture 'build-dsd-contract.ps1') @dsdOptions

  Copy-Item -LiteralPath (Join-Path $app 'native/gstreamer/still-pcm-processing.c'),
    (Join-Path $app 'native/gstreamer/still-pcm-processing.h'),
    (Join-Path $app 'scripts/still-wasapi-exclusive.hpp') -Destination $compiler
  Invoke-Check 'pcm-fixture-source' $node @((Join-Path $PSScriptRoot 'hifi-pcm-policy.test.js'), '--emit-native-fixtures', $compiler)
  @'
@echo off
setlocal
call "%STILL_HIFI_TEST_VC%" || exit /b 1
set GST_INC="/I%STILL_HIFI_TEST_SDK%\include\gstreamer-1.0" "/I%STILL_HIFI_TEST_SDK%\include\glib-2.0" "/I%STILL_HIFI_TEST_SDK%\lib\glib-2.0\include"
set GST_LIB=gstreamer-1.0.lib gstaudio-1.0.lib gstbase-1.0.lib gobject-2.0.lib glib-2.0.lib
cl /nologo /TC /std:c11 /utf-8 /W4 /WX /O2 /MD %GST_INC% still-pcm-processing.c pcm-contract.c /Fe:pcm-contract.exe /link "/LIBPATH:%STILL_HIFI_TEST_SDK%\lib" %GST_LIB% || exit /b 1
cl /nologo /TP /std:c++14 /utf-8 /W4 /WX /O2 /MD /EHsc %GST_INC% pcm-quantizer.cpp /Fe:pcm-quantizer.exe /link "/LIBPATH:%STILL_HIFI_TEST_SDK%\lib" %GST_LIB% || exit /b 1
cl /nologo /c /TC /std:c11 /utf-8 /W4 /WX /O2 /MD /D_CRT_SECURE_NO_WARNINGS /Dmain=still_protocol_main %GST_INC% "%STILL_HIFI_TEST_SRC%\still-gstreamer.c" /Fo:protocol-main.obj || exit /b 1
cl /nologo /c /TP /std:c++17 /utf-8 /W4 /WX /O2 /MD /EHsc /DSTILL_DSD_CONTRACT %GST_INC% "/I%STILL_HIFI_TEST_FIX%\.." "%STILL_HIFI_TEST_FIX%\still-dsd-protocol.cpp" /Fo:protocol-dsd.obj || exit /b 1
link /nologo /out:still-dsd-protocol.exe "/LIBPATH:%STILL_HIFI_TEST_SDK%\lib" protocol-main.obj protocol-dsd.obj "%STILL_HIFI_TEST_BUILD%\still-spectrum.obj" "%STILL_HIFI_TEST_BUILD%\gst-output.obj" "%STILL_HIFI_TEST_BUILD%\gst-media-source.obj" "%STILL_HIFI_TEST_BUILD%\still-hifi-scan.obj" "%STILL_HIFI_TEST_BUILD%\still-pcm-processing.obj" "%STILL_HIFI_TEST_BUILD%\still-dop-guard.obj" %GST_LIB% gstapp-1.0.lib ole32.lib uuid.lib winmm.lib advapi32.lib user32.lib
'@ | Set-Content -LiteralPath (Join-Path $compiler 'compile.cmd') -Encoding ASCII
  Push-Location -LiteralPath $compiler
  try { Invoke-Check 'fixture-build' $env:ComSpec @('/d', '/c', 'compile.cmd') } finally { Pop-Location }
  Invoke-Check 'native-pipe' $node @((Join-Path $app 'native/gstreamer/test-native.mjs'), $helper)
  $tests = @('--test', '--test-reporter=tap', '--test-concurrency=1') + @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'hifi-*.test.js' -File |
    Sort-Object Name | Select-Object -ExpandProperty FullName)
  Invoke-Check 'native-typed-contracts' $node $tests
  foreach ($label in @('native-pipe', 'native-typed-contracts')) {
    $summary = Get-Content -Raw -LiteralPath (Join-Path $work "$label.stdout.log")
    if ($summary -notmatch '(?m)^(?:#|\u2139) skipped 0\s*$' -or $summary -notmatch '(?m)^(?:#|\u2139) pass [1-9][0-9]*\s*$') {
      throw "$label did not exercise the full native cohort."
    }
  }
} finally {
  Get-ChildItem Env: | Where-Object {Test-IsolatedVariable $_.Name} | ForEach-Object {
    [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process')
  }
  foreach ($entry in $previous.GetEnumerator()) {
    [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
  }
}
