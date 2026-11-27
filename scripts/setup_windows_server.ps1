<#
.SYNOPSIS
    One-time setup so MorpiceHub survives reboots and is reachable on the LAN.

.DESCRIPTION
    Does two things, both idempotent — re-running is safe:

      1. Opens inbound TCP 2940 on the Private profile only. Without this
         Windows silently drops connections from other devices, and the app
         looks broken from every phone while working fine on the server itself.

      2. Registers a Scheduled Task that starts MorpiceHub-Server.bat at boot,
         "whether the user is logged on or not", and restarts it if it dies.
         The tkinter Control Center cannot be used for this: it needs an
         interactive desktop session.

.PARAMETER RunAsUser
    Account the task runs as. Defaults to SYSTEM, which needs no stored
    password. Pass a normal account if the app must reach a network share.

.EXAMPLE
    # From an *elevated* PowerShell, in the MorpiceHub folder:
    powershell -ExecutionPolicy Bypass -File scripts\setup_windows_server.ps1
#>

[CmdletBinding()]
param(
    [string] $RunAsUser = "SYSTEM",
    [int]    $Port      = 2940,
    [string] $TaskName  = "MorpiceHub"
)

$ErrorActionPreference = "Stop"

# --- Preconditions ---------------------------------------------------------

$identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "Run this from an elevated PowerShell (right-click > Run as administrator)."
}

$repoRoot   = Split-Path -Parent $PSScriptRoot
$launcher   = Join-Path $repoRoot "MorpiceHub-Server.bat"
$envFile    = Join-Path $repoRoot ".env"
$distIndex  = Join-Path $repoRoot "frontend\dist\index.html"

if (-not (Test-Path $launcher)) { Write-Error "Not found: $launcher" }
if (-not (Test-Path $envFile))  { Write-Error "No .env in $repoRoot - copy .env.example and fill it in." }

if (-not (Test-Path $distIndex)) {
    Write-Warning "frontend\dist is missing. Build it before users arrive:"
    Write-Warning "    cd frontend; npm install; npm run build"
}

# PUBLIC_URL pointing at localhost is the single most common way this
# deployment fails: Plex redirects users back to it after sign-in, so every
# phone gets sent to its own localhost and login never completes.
$publicUrl = (Select-String -Path $envFile -Pattern '^\s*PUBLIC_URL\s*=\s*(.+)$').Matches.Groups[1].Value.Trim()
if ($publicUrl -match 'localhost|127\.0\.0\.1') {
    Write-Warning "PUBLIC_URL is '$publicUrl'."
    Write-Warning "Sign-in will fail for everyone except someone using a browser on this machine."
    Write-Warning "Set it to the address people actually type, e.g. http://192.168.2.166:$Port"
}

# --- 1. Firewall -----------------------------------------------------------

$ruleName = "MorpiceHub ($Port)"
$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue

if ($existing) {
    Write-Host "Firewall rule '$ruleName' already exists - leaving it alone." -ForegroundColor DarkGray
} else {
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Description "Inbound access to the MorpiceHub web app" `
        -Direction  Inbound `
        -Action     Allow `
        -Protocol   TCP `
        -LocalPort  $Port `
        -Profile    Private | Out-Null
    Write-Host "Opened inbound TCP $Port on the Private network profile." -ForegroundColor Green
}

# --- 2. Scheduled task -----------------------------------------------------

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Write-Host "Replacing existing scheduled task '$TaskName'." -ForegroundColor DarkGray
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

$action    = New-ScheduledTaskAction -Execute $launcher -WorkingDirectory $repoRoot
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principalObj = New-ScheduledTaskPrincipal -UserId $RunAsUser -LogonType ServiceAccount -RunLevel Highest

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -RestartCount 3 `
    -ExecutionTimeLimit ([TimeSpan]::Zero)   # never kill a long-running server

Register-ScheduledTask `
    -TaskName  $TaskName `
    -Action    $action `
    -Trigger   $trigger `
    -Principal $principalObj `
    -Settings  $settings `
    -Description "Starts the MorpiceHub web app at boot." | Out-Null

Write-Host "Registered scheduled task '$TaskName' (runs at startup as $RunAsUser)." -ForegroundColor Green

# --- Done ------------------------------------------------------------------

Write-Host ""
Write-Host "Setup complete." -ForegroundColor Green
Write-Host "  Start now:  Start-ScheduledTask -TaskName $TaskName"
Write-Host "  Stop:       Stop-ScheduledTask  -TaskName $TaskName"
Write-Host "  Logs:       $repoRoot\logs\server.log"
Write-Host "  Reach it:   $publicUrl"
