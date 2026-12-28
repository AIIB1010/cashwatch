
# CashWatch automatic updater.
# The Node process starts this script and waits for update-ps-status.json.

param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$Root,
    [string]$StatusFile
)

$ErrorActionPreference = 'Stop'

$log = $null

function Log($message) {
    try {
        if ($log) {
            Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date -Format 's'), $message) -Encoding UTF8
        }
    } catch {
        # Logging must not stop the updater.
    }
}

function Status($state, $message = '') {
    if (-not $StatusFile) { return }

    $payload = @{
        state = $state
        message = $message
        at = (Get-Date).ToString('o')
    } | ConvertTo-Json -Compress

    Set-Content -LiteralPath $StatusFile -Value $payload -Encoding UTF8 -ErrorAction Stop
}

try {
    $dataDir = Join-Path $Root 'data'
    if (-not (Test-Path -LiteralPath $dataDir)) {
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    }

    $log = Join-Path $dataDir 'update.log'

    Status 'started'
    Log "Update script started. PID=$PID"
    Log "Installer=$Installer"
    Log "Root=$Root"
    Log "StatusFile=$StatusFile"

    if (-not (Test-Path -LiteralPath $Installer -PathType Leaf)) {
        throw "Installer not found: $Installer"
    }

    Start-Sleep -Seconds 2

    # Stop only processes belonging to this CashWatch installation.
    Get-CimInstance Win32_Process | Where-Object {
        $_.CommandLine -and $_.ProcessId -ne $PID -and (
            ($_.Name -eq 'node.exe' -and (
                $_.CommandLine -like "*$Root*" -or
                $_.ExecutablePath -like "$Root*"
            )) -or
            ($_.Name -match 'powershell|wscript' -and (
                $_.CommandLine -like '*CashWatch-Tray.ps1*' -or
                $_.CommandLine -like '*CashWatch.vbs*'
            ))
        )
    } | ForEach-Object {
        Log "Stopping process: $($_.Name), PID=$($_.ProcessId)"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

    # The dashboard is a separate Edge app window and survives when its Node server stops.
    # Its profile is unique to this CashWatch installation, so close only that window tree.
    $appProfile = Join-Path $Root 'data\app-window'
    $appWindows = @(Get-CimInstance Win32_Process | Where-Object {
        $_.Name -match '^(msedge|chrome|brave|vivaldi|opera)\.exe$' -and $_.CommandLine -and
        $_.CommandLine -like "*$appProfile*" -and $_.CommandLine -match '--app=http://(localhost|127\.0\.0\.1)'
    })
    if ($appWindows.Count -eq 0) {
        Log "No CashWatch browser window found for profile: $appProfile"
    } else {
        foreach ($window in $appWindows) {
            Log "Closing old CashWatch browser process tree: $($window.Name), PID=$($window.ProcessId)"
            $killer = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\taskkill.exe') `
                -ArgumentList "/PID $($window.ProcessId) /T /F" -WindowStyle Hidden -Wait -PassThru
            if ($killer.ExitCode -ne 0) { Log "taskkill returned $($killer.ExitCode) for PID $($window.ProcessId); continuing because the window may already have closed." }
        }
    }

    Start-Sleep -Seconds 2

    $installerLog = Join-Path $dataDir 'update-installer.log'
    Log "Starting installer silently. Log=$installerLog"

    $p = Start-Process `
        -FilePath $Installer `
        -WindowStyle Hidden `
        -ArgumentList @(
            '/VERYSILENT',
            '/SUPPRESSMSGBOXES',
            '/NORESTART',
            '/SP-',
            ('/LOG="' + $installerLog + '"')
        ) `
        -Wait `
        -PassThru

    Log "Installer exit code: $($p.ExitCode)"

    if ($p.ExitCode -ne 0) {
        throw "Installer exit code: $($p.ExitCode)"
    }

    Status 'installed'
    Log 'Update completed successfully.'
}
catch {
    $message = $_.Exception.Message
    Log "ERROR: $message"

    try {
        Status 'failed' $message
    } catch {
        Log "Could not write failure status: $($_.Exception.Message)"
    }
}
finally {
    try {
        if ($Installer -and (Test-Path -LiteralPath $Installer)) {
            Remove-Item -LiteralPath $Installer -Force -ErrorAction SilentlyContinue
        }
    } catch {
        Log "Could not remove installer: $($_.Exception.Message)"
    }

    try {
        $launcher = Join-Path $Root 'windows\CashWatch.vbs'
        if (Test-Path -LiteralPath $launcher) {
            Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $launcher + '"')
            Log 'CashWatch relaunch requested.'
        } else {
            Log "Launcher not found: $launcher"
        }
    } catch {
        Log "Relaunch error: $($_.Exception.Message)"
    }
}
