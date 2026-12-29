# CashWatch – אייקון במגש המערכת (פותחן לדשבורד)
# מפעיל את השרת ברקע, פותח את הדשבורד, ומאפשר לצאת. לא דורש התקנה נוספת.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$script:port = 8080
# כתובת מפורשת ולא localhost: שם יכול להגיע ל-::1, ומשתמש אחר במחשב יכול להאזין שם
$script:url  = "http://127.0.0.1:$($script:port)"
$script:openSettingsAfterStart = $args -contains '--settings'
$dataDir = if ($env:CASHWATCH_DATA) { [IO.Path]::Combine($root, $env:CASHWATCH_DATA) } else { Join-Path $root 'data' }

# כרטיס כניסה חד-פעמי, חתום במפתח שרק המשתמש הזה יכול לקרוא. אותו חישוב כמו mintTicket ב-src/session.ts
function New-Ticket {
  $file = Join-Path $dataDir '.access-key'
  $hex = ([IO.File]::ReadAllText($file)).Trim()
  if ($hex -notmatch '^[0-9a-f]{64}$') { throw "קובץ הגישה פגום: $file" }
  $key = [byte[]]@(for ($i = 0; $i -lt 64; $i += 2) { [Convert]::ToByte($hex.Substring($i, 2), 16) })
  $nonce = New-Object byte[] 16
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($nonce) } finally { $rng.Dispose() }
  $toHex = { param($bytes) -join ($bytes | ForEach-Object { $_.ToString('x2') }) }
  $payload = "$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).$(& $toHex $nonce)"
  $hmac = New-Object Security.Cryptography.HMACSHA256 (, $key)
  try { $sig = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes("cashwatch-open:v1:$payload")) } finally { $hmac.Dispose() }
  "$payload.$(& $toHex $sig)"
}

function Test-Server {
  $candidates = @()
  $portFile = Join-Path $dataDir 'dashboard-port.json'
  try {
    $saved = Get-Content -Raw -LiteralPath $portFile | ConvertFrom-Json
    if ($saved.service -eq 'CashWatch' -and [int]$saved.port -ge 1 -and [int]$saved.port -le 65535) { $candidates += [int]$saved.port }
  } catch { }
  $candidates += (@($script:port, 8080) | Select-Object -Unique)
  foreach ($candidate in $candidates) {
    try {
      $r = Invoke-RestMethod -Uri "http://127.0.0.1:$candidate/api/health" -Method Get -TimeoutSec 2
      if ($r.service -eq 'CashWatch') { $script:port = $candidate; $script:url = "http://127.0.0.1:$candidate"; return $true }
    } catch { }
  }
  return $false
}
function Test-PortOpen {
  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $script:port); $c.Close(); return $true } catch { return $false }
}
# דפדפנים שיודעים לפתוח חלון תוכנה, כולל התקנות במיקום לא רגיל. אותו סדר כמו ב-src/scrape/browsers.ts
function Get-AppBrowsers {
  $roots = @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)
  $edge = 'Microsoft\Edge\Application\msedge.exe'; $chrome = 'Google\Chrome\Application\chrome.exe'
  $paths = @("$($roots[0])\$edge", "$($roots[1])\$chrome", "$($roots[1])\$edge", "$($roots[0])\$chrome", "$($roots[2])\$chrome")
  foreach ($rel in 'BraveSoftware\Brave-Browser\Application\brave.exe', 'Vivaldi\Application\vivaldi.exe', 'Chromium\Application\chrome.exe') {
    $paths += $roots | ForEach-Object { "$_\$rel" }
  }
  $paths += "$($roots[2])\Programs\Opera\opera.exe"
  foreach ($key in 'HKCU:\SOFTWARE\Clients\StartMenuInternet', 'HKLM:\SOFTWARE\Clients\StartMenuInternet') {
    $paths += Get-ChildItem $key -ErrorAction SilentlyContinue | ForEach-Object {
      $cmd = (Get-ItemProperty "$($_.PSPath)\shell\open\command" -ErrorAction SilentlyContinue).'(default)'
      if ($cmd -match '^"?([^"]+?\\(?:msedge|chrome|brave|vivaldi|opera|chromium)\.exe)') { $Matches[1] }
    }
  }
  $paths | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
}

# חלון שכבר פתוח עולה לחזית, במקום לפתוח עוד אחד
function Show-ExistingWindow([string]$appProfile) {
  try {
    $ids = @(Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%--app=http://localhost%' OR CommandLine LIKE '%--app=http://127.0.0.1%'" | Where-Object { $_.CommandLine.IndexOf($appProfile, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { $_.ProcessId })
    if (-not $ids.Count) { return $false }
    $w = Get-Process -Id $ids -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $w) { return $false }
    # חלון שמחכה לכניסה (LOGIN_TITLE ב-src/access.ts): פותחים חדש עם כרטיס, והישן נכנס אחריו לבד
    if ($w.MainWindowTitle -like '*כניסה ל-CashWatch*') { return $false }
    if (-not ('CashWatch.Win' -as [type])) {
      Add-Type -Namespace CashWatch -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);'
    }
    if ([CashWatch.Win]::IsIconic($w.MainWindowHandle)) { [void][CashWatch.Win]::ShowWindow($w.MainWindowHandle, 9) }
    [void][CashWatch.Win]::SetForegroundWindow($w.MainWindowHandle)
    return $true
  } catch { return $false }
}

function Open-Dashboard([string]$hash = '') {
  [void](Test-Server)
  # חלון תוכנה (בלי לשוניות וכתובת) עם פרופיל נפרד. אם דפדפן אחד לא נפתח, עוברים לבא
  $appProfile = Join-Path $dataDir 'app-window'
  if (-not $hash -and (Show-ExistingWindow $appProfile)) { return }
  # בלי כרטיס נפתח דף שמסביר איך להיכנס
  $target = try { "$url/open?ticket=$(New-Ticket)$hash" } catch { "$url/$hash" }
  foreach ($b in Get-AppBrowsers) {
    try {
      Start-Process $b -ArgumentList "--app=$target", "--user-data-dir=`"$appProfile`"", '--window-size=1320,900', '--no-first-run', '--no-default-browser-check'
      return
    } catch { }
  }
  # אין במחשב דפדפן שתומך בחלון תוכנה
  Start-Process $target
}

# מופע יחיד: אם כבר רץ – רק פותחים את חלון הדשבורד
$mutex = New-Object System.Threading.Mutex($false, 'Local\CashWatchTray')
if (-not $mutex.WaitOne(0, $false)) { if ($script:openSettingsAfterStart) { Open-Dashboard '#settings' } else { Open-Dashboard }; exit }

$rt = Join-Path $root 'runtime'
$bundled = Test-Path (Join-Path $rt 'node.exe')
if ($bundled) { $env:Path = "$rt;$env:Path" }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  [System.Windows.Forms.MessageBox]::Show('Node.js לא מותקן. התקן Node.js 22 LTS מ-nodejs.org והפעל שוב.', 'CashWatch') | Out-Null
  exit 1
}

# הרצה ראשונה: התקנת תלויות (חלון גלוי, כמה דקות)
if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  $p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'npm install' -WorkingDirectory $root -Wait -PassThru
  if ($p.ExitCode -ne 0) { [System.Windows.Forms.MessageBox]::Show('ההתקנה נכשלה.', 'CashWatch') | Out-Null; exit 1 }
}

 $script:server = $null
function Start-CashWatchServer {
  if (Test-Server) { return $true }
  # אם תהליך קודם עוד עולה, לא מפעילים מופע שני. אם הוא כבר מת – אפשר להתאושש.
  if ($script:server -and -not $script:server.HasExited) { return $false }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  # מפעילים את node.exe ישירות. עטיפת cmd.exe יכולה להיכשל או להישאר כתהליך ביניים
  # אחרי עדכון, בעוד שהפעלה ידנית של אותו node עובדת.
  if ($bundled) {
    $psi.FileName = Join-Path $rt 'node.exe'
    $psi.Arguments = 'node_modules\tsx\dist\cli.mjs src\cli.ts serve'
  } else {
    $psi.FileName = (Get-Command node -ErrorAction Stop).Source
    $psi.Arguments = 'node_modules\tsx\dist\cli.mjs src\cli.ts serve'
  }
  $psi.WorkingDirectory = $root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['CASHWATCH_NO_OPEN'] = '1'
  try {
    $script:server = [System.Diagnostics.Process]::Start($psi)
    return $true
  } catch {
    return $false
  }
}
Start-CashWatchServer | Out-Null

# אייקון (נצייר אותו, כדי לא להיות תלויים בקובץ)
$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Point 0, 0), (New-Object System.Drawing.Point 32, 32), [System.Drawing.Color]::FromArgb(79, 70, 229), [System.Drawing.Color]::FromArgb(124, 58, 237))
$g.FillEllipse($brush, 1, 1, 30, 30)
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 3)
$pen.StartCap = 'Round'; $pen.EndCap = 'Round'; $pen.LineJoin = 'Round'
$g.DrawLines($pen, [System.Drawing.Point[]]@((New-Object System.Drawing.Point 7, 21), (New-Object System.Drawing.Point 13, 14), (New-Object System.Drawing.Point 18, 18), (New-Object System.Drawing.Point 25, 9)))
$g.Dispose()
$icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icon
$tray.Text = 'CashWatch'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('פתח את CashWatch')
$open.Font = New-Object System.Drawing.Font($open.Font, [System.Drawing.FontStyle]::Bold)
$open.add_Click({ Open-Dashboard })
$settings = $menu.Items.Add('הגדרות')
$settings.add_Click({ Open-Dashboard '#settings' })
$refresh = $menu.Items.Add('רענן נתונים עכשיו')
$refresh.add_Click({
  try {
    Invoke-RestMethod -Method Post -Uri "$url/api/run" -Headers @{ 'X-Requested-With' = 'cashwatch'; Authorization = "CashWatch $(New-Ticket)" } -ContentType 'application/json' -Body '{}' | Out-Null
    $tray.ShowBalloonTip(3000, 'CashWatch', 'מתחיל לרענן נתונים...', 'Info')
  } catch { $tray.ShowBalloonTip(3000, 'CashWatch', 'לא הצלחתי להתחיל רענון (ייתכן שרענון כבר רץ).', 'Warning') }
})
$menu.Items.Add('-') | Out-Null
$exit = $menu.Items.Add('יציאה (עוצר את CashWatch)')
$exit.add_Click({
  $tray.Visible = $false
  if ($server -and -not $server.HasExited) { & taskkill /PID $server.Id /T /F | Out-Null }
  [System.Windows.Forms.Application]::Exit()
})
$tray.ContextMenuStrip = $menu
$tray.add_DoubleClick({ Open-Dashboard })

# מחכים שהשרת יעלה ואז פותחים את הדשבורד
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$script:tries = 0
$timer.add_Tick({
  $script:tries++
  if (Test-Server) {
    $timer.Stop()
    $tray.ShowBalloonTip(4000, 'CashWatch פועל ברקע', 'לחץ על האייקון במגש כדי לפתוח את הדשבורד.', 'Info')
    if ($script:openSettingsAfterStart) { Open-Dashboard '#settings' } else { Open-Dashboard }
  } elseif ($script:tries -gt 120) {
    $timer.Stop()
    $tray.ShowBalloonTip(6000, 'CashWatch', 'השרת לא עלה. נסה להריץ start.bat כדי לראות את השגיאה.', 'Error')
  }
})
$timer.Start()

# עדכון/קריסה יכולים לסגור את השרת בלי לסגור את אייקון המגש. בעבר המגש נשאר
# עם mutex חי, ולחיצה נוספת פתחה localhost מת בלי להפעיל שרת. בודקים בעדינות
# כל 15 שניות ומפעילים מחדש רק אם תהליך השרת הקודם כבר הסתיים.
$health = New-Object System.Windows.Forms.Timer
$health.Interval = 15000
$health.add_Tick({
  if (-not (Test-Server) -and (-not $script:server -or $script:server.HasExited)) {
    Start-CashWatchServer | Out-Null
  }
})
$health.Start()

[System.Windows.Forms.Application]::Run((New-Object System.Windows.Forms.ApplicationContext))
$mutex.ReleaseMutex()
