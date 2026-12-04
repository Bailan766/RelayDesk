param([string]$NewSetup = 'relaydesk-windows-x64-setup.exe', [string]$NewPortable = 'relaydesk-windows-x64-portable.zip', [string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
if (!$OutputDirectory) { $OutputDirectory = Join-Path $env:TEMP ('RelayDesk-real-upgrade-' + [guid]::NewGuid().ToString('N')) }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$newPackages = @{ installer=(Resolve-Path -LiteralPath $NewSetup).Path; portable=(Resolve-Path -LiteralPath $NewPortable).Path }
$oldPackages = Join-Path $OutputDirectory 'old-packages'
New-Item -ItemType Directory -Path $oldPackages -Force | Out-Null
$download = Start-Process gh -ArgumentList 'release','download','v1.8.0','--repo','Bailan766/RelayDesk','--pattern','relaydesk-windows-x64-*','--dir',"`"$oldPackages`"" -WindowStyle Hidden -PassThru
if (!$download.WaitForExit(180000)) { $download.Kill(); throw 'Real 1.8.0 package download timed out; upgrade acceptance is blocked' }
if ($download.ExitCode -ne 0) { throw 'Required real 1.8.0 packages are unavailable; upgrade acceptance is blocked' }
$helper = Join-Path $OutputDirectory 'updater-helper.ps1'
[IO.File]::WriteAllText($helper,[IO.File]::ReadAllText((Join-Path $PSScriptRoot '../src-tauri/src/updater_helper.ps1')),[Text.UTF8Encoding]::new($true))
$reports = @()
foreach ($kind in @('portable','installer')) {
  $root = Join-Path $OutputDirectory $kind
  $installed = Join-Path $root 'installed'
  New-Item -ItemType Directory -Path $installed -Force | Out-Null
  if ($kind -eq 'portable') { Expand-Archive -LiteralPath (Join-Path $oldPackages 'relaydesk-windows-x64-portable.zip') -DestinationPath $installed }
  else {
    $old = Start-Process -FilePath (Join-Path $oldPackages 'relaydesk-windows-x64-setup.exe') -ArgumentList '/S',"/D=$installed" -WindowStyle Hidden -PassThru
    if (!$old.WaitForExit(120000)) { throw 'Old installer did not exit within two minutes' }
    if ($old.ExitCode -ne 0) { throw 'Real 1.8.0 installation failed' }
  }
  $exe = Join-Path $installed 'relaydesk.exe'
  Get-Process relaydesk -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Stop-Process -Force
  $oldVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($oldVersion -notmatch '^1\.8\.0') { throw "Expected real 1.8.0 executable, got $oldVersion" }
  $before = @(Get-ChildItem -LiteralPath $installed -File -Recurse | ForEach-Object { @{name=$_.FullName.Substring($installed.Length).TrimStart('\'); hash=(Get-FileHash -LiteralPath $_.FullName).Hash} })
  $env:RELAYDESK_PARENT_PID='2147483647'
  $env:RELAYDESK_PACKAGE_PATH=$newPackages[$kind]
  $env:RELAYDESK_TARGET_EXE=$exe
  $env:RELAYDESK_INSTALL_DIR=$installed
  $env:RELAYDESK_RESULT_PATH=Join-Path $root 'result.json'
  $env:RELAYDESK_LOG_PATH=Join-Path $root 'updater.log'
  $env:RELAYDESK_TARGET_VERSION='2.0.0'
  $env:RELAYDESK_INSTALL_KIND=$kind
  $env:RELAYDESK_DATA_DIR=''
  Write-Output "Testing real $kind upgrade from $oldVersion"
  $process=Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$helper`"" -WindowStyle Hidden -PassThru
  if (!$process.WaitForExit(240000)) { throw 'Update helper exceeded four minute acceptance timeout' }
  $outcome=Get-Content -LiteralPath $env:RELAYDESK_RESULT_PATH -Raw -Encoding UTF8 | ConvertFrom-Json
  try {
    if ($process.ExitCode -ne 0 -or $outcome.status -ne 'succeeded') { throw "Real $kind upgrade failed: $($outcome | ConvertTo-Json -Compress)" }
    $newVersion=(Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    if ($newVersion -notmatch '^2\.0\.0') { throw "Wrong target executable version: $newVersion" }
  } finally {
    # Only the test installation's exact executable can be stopped here.
    Get-Process relaydesk -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Stop-Process -Force
    Start-Sleep -Seconds 2
  }
  & $outcome.rollbackPath
  foreach ($file in $before) {
    if ((Get-FileHash -LiteralPath (Join-Path $installed $file.name)).Hash -ne $file.hash) { throw "Old $kind file hash not restored: $($file.name)" }
  }
  $reports += @{kind=$kind; from=$oldVersion; to=$newVersion; startupConfirmed=$true; rollbackHashesMatch=$true; oldFiles=$before.Count}
  if ($kind -eq 'installer') {
    $uninstaller=Get-ChildItem -LiteralPath $installed -Filter 'uninstall*.exe' | Select-Object -First 1
    if ($uninstaller) { Start-Process -FilePath $uninstaller.FullName -ArgumentList '/S' -WindowStyle Hidden -Wait | Out-Null }
  }
}
$reports | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $OutputDirectory 'results.json') -Encoding UTF8
$reports | ConvertTo-Json -Compress
exit 0
