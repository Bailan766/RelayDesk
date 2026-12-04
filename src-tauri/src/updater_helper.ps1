$ErrorActionPreference = 'Stop'
$parentPid = [int]$env:RELAYDESK_PARENT_PID
$pkg = $env:RELAYDESK_PACKAGE_PATH
$targetExe = $env:RELAYDESK_TARGET_EXE
$installDir = [IO.Path]::GetFullPath($env:RELAYDESK_INSTALL_DIR).TrimEnd('\')
$resultPath = $env:RELAYDESK_RESULT_PATH
$logPath = $env:RELAYDESK_LOG_PATH
$ver = $env:RELAYDESK_TARGET_VERSION
$kind = $env:RELAYDESK_INSTALL_KIND
$transaction = Join-Path (Split-Path -Parent $resultPath) ('recovery-' + [guid]::NewGuid().ToString('N'))
$backup = Join-Path $transaction 'files'
$stage = Join-Path $transaction 'stage'
$receiptPath = Join-Path $transaction 'startup.json'
$nonce = [guid]::NewGuid().ToString('N')
$phase = 'waiting-for-exit'
$mutated = $false
$backupReady = $false
function Write-Log([string]$message) {
  Add-Content -LiteralPath $logPath -Value "$(Get-Date -Format o) $phase $message" -Encoding UTF8
}
function Write-Result([string]$status, [string]$message, $exitCode) {
  $obj = [ordered]@{status=$status; targetVersion=$ver; message=$message; exitCode=$exitCode;
    installerPath=$pkg; logPath=$logPath; timestamp=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds();
    failureStage=$phase; recoveryPath=$transaction; rollbackPath=(Join-Path $transaction 'restore.ps1')}
  $tmp = "$resultPath.tmp"
  [IO.File]::WriteAllText($tmp, ($obj | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tmp -Destination $resultPath -Force
}
function Inventory([string]$root) {
  @(Get-ChildItem -LiteralPath $root -File -Recurse -Force | ForEach-Object {
    @{name=$_.FullName.Substring($root.Length).TrimStart('\'); sha256=(Get-FileHash -LiteralPath $_.FullName).Hash}
  })
}
function Copy-Tree([string]$from, [string]$to) {
  New-Item -ItemType Directory -Path $to -Force | Out-Null
  foreach ($item in Get-ChildItem -LiteralPath $from -Force) {
    Copy-Item -LiteralPath $item.FullName -Destination $to -Recurse -Force
  }
}
try {
  if (!(Test-Path -LiteralPath $targetExe -PathType Leaf)) { throw 'Installed executable is missing' }
  if ([IO.Path]::GetFullPath($targetExe) -ne (Join-Path $installDir 'relaydesk.exe')) { throw 'Target directory mismatch' }
  foreach ($item in Get-ChildItem -LiteralPath $installDir -Force -Recurse) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Installation contains reparse points' }
  }
  if (Get-Process -Id $parentPid -ErrorAction SilentlyContinue) {
    Wait-Process -Id $parentPid -Timeout 30 -ErrorAction Stop
  }
  New-Item -ItemType Directory -Path $transaction -Force | Out-Null
  if ($kind -eq 'portable') {
    $phase = 'unpacking'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($pkg)
    try {
      $expanded = 0L
      if ($archive.Entries.Count -gt 4096) { throw 'Archive contains too many files' }
      foreach ($entry in $archive.Entries) {
        $dest = [IO.Path]::GetFullPath((Join-Path $stage $entry.FullName))
        if (!$dest.StartsWith($stage + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Archive path escapes staging directory' }
        if (($entry.ExternalAttributes -shr 16 -band 0xF000) -eq 0xA000) { throw 'Archive symlinks are not supported' }
        $expanded += $entry.Length
        if ($expanded -gt 536870912) { throw 'Expanded archive exceeds limit' }
      }
    } finally { $archive.Dispose() }
    [IO.Compression.ZipFile]::ExtractToDirectory($pkg, $stage)
    $source = $stage
    if (!(Test-Path -LiteralPath (Join-Path $source 'relaydesk.exe'))) {
      $nested = @(Get-ChildItem -LiteralPath $stage -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'relaydesk.exe') })
      if ($nested.Count -ne 1) { throw 'Portable executable missing or ambiguous' }
      $source = $nested[0].FullName
    }
  } elseif ($kind -ne 'installer') { throw 'Unknown installation kind' }
  $phase = 'backing-up'
  $inventory = Inventory $installDir
  Copy-Tree $installDir $backup
  foreach ($file in $inventory) {
    if ((Get-FileHash -LiteralPath (Join-Path $backup $file.name)).Hash -ne $file.sha256) { throw 'Backup hash mismatch' }
  }
  [IO.File]::WriteAllText((Join-Path $transaction 'inventory.json'), (ConvertTo-Json -InputObject @($inventory) -Depth 4), [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText((Join-Path $transaction 'target.txt'), $installDir, [Text.UTF8Encoding]::new($false))
  $restoreScript = @'
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = [IO.File]::ReadAllText((Join-Path $root 'target.txt'))
$original = Get-Content -LiteralPath (Join-Path $root 'inventory.json') -Raw | ConvertFrom-Json
if (!(Test-Path -LiteralPath (Join-Path $root 'files\relaydesk.exe'))) { throw 'Recovery source missing' }
foreach ($item in Get-ChildItem -LiteralPath $target -Recurse -Force) {
 if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Target contains reparse points' }
}
$names = @{}
foreach ($item in $original) {
 $path = [IO.Path]::GetFullPath((Join-Path $target $item.name))
 if (!$path.StartsWith($target + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid recovery path' }
 $source = Join-Path $root ('files\' + $item.name)
 if ((Get-FileHash -LiteralPath $source).Hash -ne $item.sha256) { throw 'Recovery backup damaged' }
 $names[$item.name] = $true
}
foreach ($item in Get-ChildItem -LiteralPath $target -File -Recurse -Force) {
 $name = $item.FullName.Substring($target.Length).TrimStart('\')
 if (!$names.ContainsKey($name)) { Remove-Item -LiteralPath $item.FullName -Force }
}
foreach ($item in $original) {
 $dest = Join-Path $target $item.name
 New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
 Copy-Item -LiteralPath (Join-Path $root ('files\' + $item.name)) -Destination $dest -Force
 if ((Get-FileHash -LiteralPath $dest).Hash -ne $item.sha256) { throw 'Restored hash mismatch' }
}
if (Test-Path -LiteralPath (Join-Path $root 'workspace-target.txt')) {
 $data = [IO.File]::ReadAllText((Join-Path $root 'workspace-target.txt'))
 if (!(Test-Path -LiteralPath $data)) { New-Item -ItemType Directory -Path $data -Force | Out-Null }
 foreach ($item in Get-ChildItem -LiteralPath $data -Recurse -Force) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Workspace contains reparse points' }
 }
 # Keep any data created after upgrading before restoring the old schema.
 $later = Join-Path $root ('workspace-after-update-' + [guid]::NewGuid().ToString('N'))
 New-Item -ItemType Directory -Path $later | Out-Null
 foreach ($item in Get-ChildItem -LiteralPath $data -Force) { Copy-Item -LiteralPath $item.FullName -Destination $later -Recurse -Force }
 foreach ($name in @('relaydesk.db','relaydesk.db-wal','relaydesk.db-shm')) {
  $file = Join-Path $data $name
  if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
 }
 foreach ($item in Get-ChildItem -LiteralPath (Join-Path $root 'workspace') -Force) { Copy-Item -LiteralPath $item.FullName -Destination $data -Recurse -Force }
}
'@
  [IO.File]::WriteAllText((Join-Path $transaction 'restore.ps1'), $restoreScript, [Text.UTF8Encoding]::new($true))
  if ($env:RELAYDESK_DATA_DIR -and (Test-Path -LiteralPath $env:RELAYDESK_DATA_DIR)) {
    Copy-Tree $env:RELAYDESK_DATA_DIR (Join-Path $transaction 'workspace')
    [IO.File]::WriteAllText((Join-Path $transaction 'workspace-target.txt'), [IO.Path]::GetFullPath($env:RELAYDESK_DATA_DIR), [Text.UTF8Encoding]::new($false))
  }
  $backupReady = $true
  $phase = 'replacing-files'; $mutated = $true
  if ($kind -eq 'portable') {
    Copy-Tree $source $installDir
    foreach ($file in (Inventory $source)) {
      if ((Get-FileHash -LiteralPath (Join-Path $installDir $file.name)).Hash -ne $file.sha256) { throw 'Replaced file hash mismatch' }
    }
  }
  else {
    $phase = 'awaiting-installer-exit'
    $installer = Start-Process -FilePath $pkg -ArgumentList "/S /D=$installDir" -PassThru
    if (!$installer.WaitForExit(120000)) {
      Write-Result 'recovery_available' '安装程序仍未退出，禁止并行恢复；请关闭安装程序后使用恢复入口' $null
      exit 3
    }
    $phase = 'replacing-files'
    if ($installer.ExitCode -ne 0) { throw "Installer exited with $($installer.ExitCode)" }
  }
  $phase = 'awaiting-startup'
  Write-Result 'pending_confirmation' '文件已替换，等待新版本启动确认；恢复备份已保留' 0
  $env:RELAYDESK_STARTUP_RECEIPT = $receiptPath
  $env:RELAYDESK_STARTUP_NONCE = $nonce
  $env:RELAYDESK_STARTUP_VERSION = $ver
  $child = Start-Process -FilePath $targetExe -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  do {
    Start-Sleep -Milliseconds 500
    if (Test-Path -LiteralPath $receiptPath) {
      $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
      if ($receipt.nonce -eq $nonce -and $receipt.version -eq $ver -and $receipt.exe -eq $targetExe -and !$child.HasExited) {
        $phase = 'confirmed'
        Write-Result 'succeeded' "已确认 v$ver 启动，恢复备份仍保留" 0
        Write-Log 'Startup receipt accepted'
        exit 0
      }
    }
  } while ([DateTime]::UtcNow -lt $deadline -and !$child.HasExited)
  Write-Result 'recovery_available' '未确认新版本启动，请退出应用后运行恢复脚本；未删除备份' $null
  exit 2
} catch {
  $failure = $_.Exception.Message
  if ($mutated -and $backupReady -and $phase -ne 'awaiting-startup') {
    try {
      & (Join-Path $transaction 'restore.ps1')
      Write-Result 'rolled_back' "更新失败：$failure；旧文件摘要已验证恢复" $null
    } catch { Write-Result 'recovery_failed' "更新失败：$failure；自动恢复失败：$($_.Exception.Message)" $null }
  } else { Write-Result 'failed' "更新未完成：$failure；备份保留于 $transaction" $null }
  Write-Log $failure
  exit 1
}
