param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
if (!$OutputDirectory) { $OutputDirectory = Join-Path $env:TEMP ('relaydesk-updater-test-' + [guid]::NewGuid().ToString('N')) }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$fixture = Join-Path $OutputDirectory 'fixture.exe'
$fixtureSource = @'
using System;
using System.IO;
using System.Threading;
class StartupFixture {
 public static void Main() {
  if (File.Exists(System.Reflection.Assembly.GetExecutingAssembly().Location + ".skip")) return;
  var receipt = Environment.GetEnvironmentVariable("RELAYDESK_STARTUP_RECEIPT");
  if (receipt != null) {
   var nonce = Environment.GetEnvironmentVariable("RELAYDESK_STARTUP_NONCE");
   var version = Environment.GetEnvironmentVariable("RELAYDESK_STARTUP_VERSION");
   var exe = System.Reflection.Assembly.GetExecutingAssembly().Location.Replace("\\", "\\\\");
   File.WriteAllText(receipt, "{\"nonce\":\""+nonce+"\",\"version\":\""+version+"\",\"exe\":\""+exe+"\"}");
   Thread.Sleep(2000);
  }
 }
}
'@
Add-Type -TypeDefinition $fixtureSource -OutputAssembly $fixture -OutputType ConsoleApplication
$helper = Join-Path $OutputDirectory 'updater-helper.ps1'
$source = Join-Path $PSScriptRoot '../src-tauri/src/updater_helper.ps1'
[IO.File]::WriteAllText($helper, [IO.File]::ReadAllText($source), [Text.UTF8Encoding]::new($true))
$results = @()
foreach ($scenario in @('success', 'copy_failure', 'startup_failure', 'missing_exe', 'zip_escape', 'locked_file')) {
  $root = Join-Path $OutputDirectory $scenario
  $installed = Join-Path $root 'installed'
  $package = Join-Path $root 'package'
  New-Item -ItemType Directory -Path $installed,$package -Force | Out-Null
  Copy-Item -LiteralPath $fixture -Destination (Join-Path $installed 'relaydesk.exe')
  [IO.File]::WriteAllText((Join-Path $installed 'payload.txt'), 'baseline')
  $before = @(Get-ChildItem -LiteralPath $installed -File | ForEach-Object { @{name=$_.Name;hash=(Get-FileHash -LiteralPath $_.FullName).Hash} })
  Copy-Item -LiteralPath $fixture -Destination (Join-Path $package 'relaydesk.exe')
  [IO.File]::WriteAllText((Join-Path $package 'payload.txt'), 'modified')
  $zip = Join-Path $root 'update.zip'
  if ($scenario -eq 'copy_failure') {
    # Fault injection applies only to this test-local script, after files were copied.
    $faultHelper = Join-Path $root 'fault-helper.ps1'
    $faultSource = [IO.File]::ReadAllText($helper).Replace('Copy-Tree $source $installDir', 'Copy-Tree $source $installDir; throw ''injected copy failure''')
    [IO.File]::WriteAllText($faultHelper, $faultSource, [Text.UTF8Encoding]::new($true))
  }
  if ($scenario -eq 'startup_failure') { [IO.File]::WriteAllText((Join-Path $package 'relaydesk.exe.skip'), 'skip receipt') }
  if ($scenario -eq 'missing_exe') { Remove-Item -LiteralPath (Join-Path $package 'relaydesk.exe') }
  Compress-Archive -Path (Join-Path $package '*') -DestinationPath $zip
  if ($scenario -eq 'zip_escape') {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Update)
    try { $entry=$archive.CreateEntry('../escape.txt'); $writer=[IO.StreamWriter]::new($entry.Open()); $writer.Write('escape'); $writer.Dispose() }
    finally { $archive.Dispose() }
  }
  $env:RELAYDESK_PARENT_PID = '2147483647'
  $env:RELAYDESK_PACKAGE_PATH = $zip
  $env:RELAYDESK_TARGET_EXE = Join-Path $installed 'relaydesk.exe'
  $env:RELAYDESK_INSTALL_DIR = $installed
  $env:RELAYDESK_RESULT_PATH = Join-Path $root 'result.json'
  $env:RELAYDESK_LOG_PATH = Join-Path $root 'update.log'
  $env:RELAYDESK_TARGET_VERSION = '2.0.0'
  $env:RELAYDESK_INSTALL_KIND = 'portable'
  $env:RELAYDESK_DATA_DIR = ''
  $lock = $null
  if ($scenario -eq 'locked_file') { $lock = [IO.File]::Open((Join-Path $installed 'payload.txt'), 'Open', 'ReadWrite', 'None') }
  try {
    $runHelper = if ($scenario -eq 'copy_failure') { $faultHelper } else { $helper }
    $process = Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$runHelper`"" -PassThru -Wait
  } finally { if ($lock) { $lock.Dispose() } }
  $outcome = Get-Content -LiteralPath $env:RELAYDESK_RESULT_PATH -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($scenario -eq 'success') {
    if ($outcome.status -ne 'succeeded' -or (Get-Content -LiteralPath (Join-Path $installed 'payload.txt') -Raw) -ne 'modified') { throw "Success scenario failed: $($outcome | ConvertTo-Json)" }
    # A separate invocation of the exported recovery entry must restore all baseline hashes.
    Start-Sleep -Seconds 2
    & $outcome.rollbackPath
  } elseif ($scenario -eq 'startup_failure') {
    if ($outcome.status -ne 'recovery_available') { throw 'Unconfirmed startup incorrectly reported' }
    & $outcome.rollbackPath
  } else {
    if ($outcome.status -eq 'succeeded') { throw "$scenario incorrectly succeeded" }
    if ($scenario -eq 'copy_failure' -and $outcome.status -ne 'rolled_back') { throw "Copy failure did not restore: $($outcome | ConvertTo-Json)" }
  }
  foreach ($file in $before) { if ((Get-FileHash -LiteralPath (Join-Path $installed $file.name)).Hash -ne $file.hash) { throw "$scenario baseline hash mismatch: $($file.name)" } }
  if (Test-Path -LiteralPath (Join-Path $root 'escape.txt')) { throw 'ZIP escaped staging directory' }
  $results += @{scenario=$scenario; status=$outcome.status; exitCode=$process.ExitCode; restoredHashes=$true}
}
$results | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $OutputDirectory 'results.json') -Encoding UTF8
$results | ConvertTo-Json -Compress
exit 0
