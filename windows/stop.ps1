# עוצר את CashWatch שמותקן בתיקייה הזו, לפני החלפת הקבצים או הסרה. המתקין מריץ אותו.
# בלי זה קבצים נעולים מציגים אזהרות, והמגש הישן ממשיך לרוץ עם הקוד הקודם.
param([Parameter(Mandatory = $true)][string]$Root)
$ErrorActionPreference = 'Stop'
$prefix = $Root.TrimEnd('\') + '\'
# אותו חישוב כמו במגש: CASHWATCH_DATA יכול להעביר את הנתונים למקום אחר
$dataDir = if ($env:CASHWATCH_DATA) { [IO.Path]::GetFullPath([IO.Path]::Combine($prefix, $env:CASHWATCH_DATA)) } else { "${prefix}data" }
$dataPrefix = $dataDir.TrimEnd('\') + '\'

function Test-Contains([string]$text, [string]$part) { $text -and $text.IndexOf($part, [StringComparison]::OrdinalIgnoreCase) -ge 0 }

# המגש ראשון: הוא מפעיל מחדש שרת שנסגר
function Get-Running {
  $all = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID })
  $all | Where-Object { $_.Name -match '^(powershell|pwsh|wscript)\.exe$' -and ((Test-Contains $_.CommandLine "${prefix}windows\CashWatch-Tray.ps1") -or (Test-Contains $_.CommandLine "${prefix}windows\CashWatch.vbs")) }
  $all | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and $_.Name -match '^(node|esbuild)\.exe$' }
  $all | Where-Object { $_.Name -match '^(msedge|chrome|brave|vivaldi|opera|chromium)\.exe$' -and (Test-Contains $_.CommandLine '--user-data-dir=') -and (Test-Contains $_.CommandLine $dataPrefix) }
}

for ($i = 0; $i -lt 20; $i++) {
  $running = @(Get-Running)
  if (-not $running.Count) { exit 0 }
  foreach ($p in $running) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}
exit 1
