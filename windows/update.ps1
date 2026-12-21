# CashWatch – עדכון אוטומטי: עוצר את התוכנה, מריץ את המתקין בשקט (נתוני data לא נוגעים) ומפעיל מחדש.
# מופעל מתוך התוכנה (src/update.ts) ואינו מיועד להרצה ידנית.
param([Parameter(Mandatory = $true)][string]$Installer, [Parameter(Mandatory = $true)][string]$Root, [string]$StatusFile)
$ErrorActionPreference = 'Stop'
$log = Join-Path $Root 'data\update.log'
function Log($m) { try { Add-Content -Path $log -Value ("{0} {1}" -f (Get-Date -Format 's'), $m) -Encoding UTF8 } catch { } }
function Status($state, $message = '') {
  if (-not $StatusFile) { return }
  try { @{ state = $state; message = $message; at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress | Set-Content -LiteralPath $StatusFile -Encoding UTF8 }
  catch { Log "status write error ($state): $($_.Exception.Message)" }
}
Log "update start: $Installer"
Status 'started'
try {
  # Keep executable strings ASCII: Windows PowerShell 5.1 reads non-BOM scripts using the local legacy code page.
  if (-not (Test-Path -LiteralPath $Installer)) { throw "Installer not found: $Installer" }
  Start-Sleep -Seconds 2
  # עוצרים רק תהליכים של ההתקנה הזו (node של התיקייה, המגש, ה-wscript) – לא את הסקריפט הנוכחי
  Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and $_.ProcessId -ne $PID -and (
      ($_.Name -eq 'node.exe' -and ($_.CommandLine -like "*$Root*" -or $_.ExecutablePath -like "$Root*")) -or
      ($_.Name -match 'powershell|wscript' -and ($_.CommandLine -like '*CashWatch-Tray.ps1*' -or $_.CommandLine -like '*CashWatch.vbs*'))
    )
  } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  $installerLog = Join-Path $Root 'data\update-installer.log'
  $p = Start-Process -FilePath $Installer -ArgumentList @('/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/LOG="' + $installerLog + '"')) -Wait -PassThru
  Log "installer exit code: $($p.ExitCode)"
  if ($p.ExitCode -ne 0) { throw "Installer exit code: $($p.ExitCode)" }
  Status 'installed'
} catch {
  Log "error: $($_.Exception.Message)"
  Status 'failed' $_.Exception.Message
}
finally {
  try { Remove-Item -Path $Installer -Force -ErrorAction SilentlyContinue } catch { }
  try {
    Start-Process 'wscript.exe' -ArgumentList ('"' + (Join-Path $Root 'windows\CashWatch.vbs') + '"')
    Log 'relaunched'
  } catch { Log "relaunch error: $($_.Exception.Message)" }
}
