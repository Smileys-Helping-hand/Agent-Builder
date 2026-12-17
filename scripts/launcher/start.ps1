# Start Agent Builder - everything, in one go.
#
# Starts the local model, the builder itself, and (unless told not to) a tunnel
# so your phone can reach this machine from anywhere. Then prints a QR code that
# connects the app in one scan.
#
# Close this window, or press Ctrl+C, to stop everything it started.

param(
    [switch]$NoTunnel,
    # Use the public tunnel even when Tailscale is connected - needed when the
    # phone is signed into a different Tailscale account, and so on a different
    # tailnet, and therefore cannot see this machine.
    [switch]$ForceTunnel,
    [switch]$Quiet,
    [switch]$Daemon,
    # Open the app in the browser once everything is up (the desktop's "Open
    # Agent Builder" does this; starting at logon does not).
    [switch]$Open,
    # Start on the code as it is, without fetching updates from GitHub first.
    [switch]$NoUpdate
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $repo

$dataDir = Join-Path $repo "data"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$pidFile = Join-Path $dataDir "launcher-pids.json"
$urlFile = Join-Path $dataDir "remote-url.txt"
$tunnelLog = Join-Path $dataDir "tunnel.log"
$apiLog = Join-Path $dataDir "api.log"
$launcherLog = Join-Path $dataDir "launcher.log"

# One line per thing the launcher did on its own, so "why was it down at 7pm"
# has an answer. Kept short: the newest 500 lines.
function Write-LauncherLog($text) {
    $line = "{0}  {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $text
    Add-Content -Path $launcherLog -Value $line -Encoding ascii -ErrorAction SilentlyContinue
    $lines = Get-Content $launcherLog -ErrorAction SilentlyContinue
    if ($lines.Count -gt 500) { $lines | Select-Object -Last 500 | Set-Content $launcherLog -Encoding ascii -ErrorAction SilentlyContinue }
}
# Each start appends to its log; past 5 MB keep one previous file instead of growing for ever.
function Limit-Log($path) {
    $item = Get-Item $path -ErrorAction SilentlyContinue
    if ($item -and $item.Length -gt 5MB) { Move-Item $path "$path.old" -Force -ErrorAction SilentlyContinue }
}

# Ollama's output, so a model server that dies leaves a trace. "ollama serve"
# started bare wrote nowhere: on 2026-12-16 it exited 12-24 s after every start
# and nothing recorded why. It goes where Ollama's own app keeps it
# (%LOCALAPPDATA%\Ollama\server.log, which Jarvis's bridge can read); over 5 MB
# at a start it becomes server-1.log, as Ollama's app names its old logs.
function Start-OllamaLogged($exe) {
    $logDir = Join-Path $env:LOCALAPPDATA "Ollama"
    New-Item -ItemType Directory -Force -Path $logDir -ErrorAction SilentlyContinue | Out-Null
    $log = Join-Path $logDir "server.log"
    $item = Get-Item $log -ErrorAction SilentlyContinue
    if ($item -and $item.Length -gt 5MB) { Move-Item $log (Join-Path $logDir "server-1.log") -Force -ErrorAction SilentlyContinue }
    Add-Content -Path $log -Value ("`n==== ollama serve started by the launcher {0} ====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss")) -Encoding ascii -ErrorAction SilentlyContinue
    try {
        $wrapper = Start-Process -FilePath "cmd.exe" -ArgumentList "/s /c `"`"$exe`" serve >> `"$log`" 2>&1`"" -WindowStyle Hidden -PassThru
        # The launcher stops what it started by process id: hand back Ollama's own id, not cmd's.
        for ($i = 0; $i -lt 20; $i++) {
            $child = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($wrapper.Id)" -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -like "ollama*" } | Select-Object -First 1
            if ($child) { return $child.ProcessId }
            if ($wrapper.HasExited) { break }
            Start-Sleep -Milliseconds 250
        }
        if (-not $wrapper.HasExited) { return $wrapper.Id }
        Write-LauncherLog "Model server could not start with its log (cmd exited); starting it the old way"
    } catch {
        Write-LauncherLog "Model server could not start with its log ($($_.Exception.Message)); starting it the old way"
    }
    # The fallback is the launcher's old start: no log, but the model server runs.
    $process = Start-Process -FilePath $exe -ArgumentList "serve" -WindowStyle Hidden -PassThru
    return $process.Id
}

# First, so a start that goes wrong later still shows it happened.
Write-LauncherLog "Launcher starting"

# A click inside a console window selects text ("QuickEdit") and pauses the
# script until a key is pressed: the launcher then sat on "Starting the model
# server..." or "Starting the builder..." for hours. Switch QuickEdit off for
# this window so a stray click can never stop it.
try {
    Add-Type -Namespace AB -Name Console -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetStdHandle(int h);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(System.IntPtr h, out uint m);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(System.IntPtr h, uint m);
'@ -ErrorAction Stop
    $stdin = [AB.Console]::GetStdHandle(-10)
    [uint32]$mode = 0
    if ([AB.Console]::GetConsoleMode($stdin, [ref]$mode)) {
        # ENABLE_EXTENDED_FLAGS on, ENABLE_QUICK_EDIT_MODE off.
        [void][AB.Console]::SetConsoleMode($stdin, (($mode -bor 0x80) -band (-bnot 0x40)))
    }
} catch { }

# Where the start has got to, for the Host Manager, the app and Jarvis
# ("Starting the builder - 45s"), so a slow start shows as slow, not as dead.
$statusFile = Join-Path $dataDir "launcher-status.json"
$script:stepSince = Get-Date
function Set-LauncherStep($step, $detail = "") {
    if ($step -ne $script:currentStep) { $script:stepSince = Get-Date; $script:currentStep = $step }
    $value = [ordered]@{ step = $step; detail = $detail; since = $script:stepSince.ToString("o"); updatedAt = (Get-Date).ToString("o"); pid = $PID }
    try { [System.IO.File]::WriteAllText($statusFile, ($value | ConvertTo-Json -Compress)) } catch { }
}
Set-LauncherStep "Starting"

# Things switched off on purpose from the Host Manager stay off: the launcher
# does not start or restart them. Starting the launcher means the builder is wanted.
$holdsFile = Join-Path $dataDir "host-holds.json"
function Test-Held($id) {
    if (-not (Test-Path $holdsFile)) { return $false }
    try { return [bool]((Get-Content $holdsFile -Raw | ConvertFrom-Json).$id) } catch { return $false }
}
function Set-Held($id, [bool]$on) {
    $holds = @{}
    if (Test-Path $holdsFile) {
        try { (Get-Content $holdsFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $holds[$_.Name] = $_.Value } } catch { }
    }
    if ($on) { $holds[$id] = @{ since = (Get-Date).ToString("o"); by = "launcher closed" } } else { $holds.Remove($id) }
    try { [System.IO.File]::WriteAllText($holdsFile, ($holds | ConvertTo-Json -Compress)) } catch { }
}
Set-Held "agent-builder" $false

# The Host Manager (scripts/host-manager): what runs on this PC and the switches
# for it, separate from the builder so it answers while the builder is down.
$hostManagerScript = Join-Path $repo "scripts\host-manager\host-manager.mjs"
$hostManagerLog = Join-Path $dataDir "host-manager.log"
function Start-HostManager {
    if (-not (Test-Path $hostManagerScript)) { return }
    if (Test-Endpoint "http://127.0.0.1:4100/api/health" 3) { return }
    Limit-Log $hostManagerLog
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c node `"$hostManagerScript`" >> `"$hostManagerLog`" 2>&1" `
        -WorkingDirectory $repo -WindowStyle Hidden | Out-Null
}

# Game mode (set from the app): the graphics card is the gamer's, so the model
# server stays off until it is switched off again. See src/utils/GameMode.ts.
$gameModeFile = Join-Path $dataDir "game-mode.json"
function Test-GameMode {
    if (-not (Test-Path $gameModeFile)) { return $false }
    try { return [bool]((Get-Content $gameModeFile -Raw | ConvertFrom-Json).on) } catch { return $false }
}

$started = @{ api = $null; ollama = $null; tunnel = $null; jarvis = $null; jarvisAgent = $null }

function Write-Step($text) {
    if (-not $Quiet) { Write-Host "  $text" -ForegroundColor Gray }
}

function Write-Good($text) {
    if (-not $Quiet) { Write-Host "  $text" -ForegroundColor Green }
}

function Test-Endpoint($url, $timeoutSeconds = 3) {
    try {
        Invoke-WebRequest -Uri $url -TimeoutSec $timeoutSeconds -UseBasicParsing | Out-Null
        return $true
    } catch {
        return $false
    }
}

function Wait-For($url, $seconds, $what) {
    $start = Get-Date
    $nextNote = 15
    while (((Get-Date) - $start).TotalSeconds -lt $seconds) {
        if (Test-Endpoint $url 2) { return $true }
        $waited = [int]((Get-Date) - $start).TotalSeconds
        if ($waited -ge $nextNote) {
            if (-not $Quiet) { Write-Host "    ...still waiting for $what ($waited s)" -ForegroundColor DarkGray }
            Set-LauncherStep "Waiting for $what" "$waited s of $seconds s"
            $nextNote += 15
        }
        Start-Sleep -Seconds 1
    }
    Write-Host "  $what did not answer within $seconds seconds." -ForegroundColor Yellow
    Set-LauncherStep "Waiting for $what" "no answer after $seconds s; carrying on"
    return $false
}

Start-HostManager

if (-not $Quiet) {
    Write-Host ""
    Write-Host "  Agent Builder" -ForegroundColor Cyan
    Write-Host "  ---------------------------------------------" -ForegroundColor DarkGray
}

# --- 0. bring the code up to date ---------------------------------------------
# Every start picks up what has been merged on GitHub, so restarting is all an
# update needs. Fast-forward only: if this PC has its own commits or edits in
# the way, git refuses, nothing is overwritten, and it starts as it is.
if (-not $NoUpdate -and (Test-Path (Join-Path $repo ".git")) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    Set-LauncherStep "Updating from GitHub"
    # git and npm write progress to stderr; Windows PowerShell would treat that
    # as a failure under "Stop" and end the launcher. An update must never stop a start.
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $before = (& git rev-parse HEAD 2>$null)
    $pulled = $false
    try {
        $env:GIT_TERMINAL_PROMPT = "0"
        $env:GCM_INTERACTIVE = "never"
        # At logon the network may not be up yet, and a credential window can
        # wait for ever: give the update a minute, then start as it is. (After
        # one reboot the launcher never got past here, and the builder stayed down.)
        $gitLog = Join-Path $dataDir "git-update.log"
        $git = Start-Process git -ArgumentList "pull", "--ff-only", "--quiet" -NoNewWindow -PassThru `
            -RedirectStandardOutput "$gitLog.out" -RedirectStandardError $gitLog
        $null = $git.Handle  # without this, Windows PowerShell never reports the exit code
        # Two minutes: on a busy, slow disk one minute was not always enough.
        if ($git.WaitForExit(120000)) {
            $pulled = ($git.ExitCode -eq 0)
            $output = (Get-Content $gitLog -Raw -ErrorAction SilentlyContinue)
        } else {
            & taskkill.exe /T /F /PID $git.Id 2>&1 | Out-Null
            $output = "git pull did not finish within two minutes (no network yet, or the disk is busy)"
        }
    } catch {
        $output = $_.Exception.Message
    }
    $after = (& git rev-parse HEAD 2>$null)
    if (-not $pulled) {
        Write-Host "  Could not update from GitHub (starting as it is): $("$output".Trim().Split([Environment]::NewLine)[0])" -ForegroundColor Yellow
        Write-LauncherLog "Update skipped: $("$output".Trim().Split([Environment]::NewLine)[0])"
    } elseif ($before -ne $after) {
        $changed = (& git diff --name-only $before $after 2>$null)
        Write-Good "Updated to $($after.Substring(0, 7)) ($(@($changed).Count) file(s) changed)"
        Write-LauncherLog "Updated $($before.Substring(0, 7)) -> $($after.Substring(0, 7))"
        if ($changed -match '^(package\.json|package-lock\.json)$') {
            Write-Step "Installing the builder's packages..."
            Set-LauncherStep "Installing packages after an update"
            & npm install --no-audit --no-fund 2>&1 | Out-Null
        }
        if (($changed -match '^remote/') -and (Test-Path (Join-Path $repo "remote\node_modules"))) {
            Write-Step "Rebuilding the app this PC serves..."
            Push-Location (Join-Path $repo "remote")
            if ($changed -match '^remote/package(-lock)?\.json$') { & npm install --no-audit --no-fund 2>&1 | Out-Null }
            & npm run build 2>&1 | Out-Null
            Pop-Location
        }
    } else {
        Write-Good "Up to date ($($after.Substring(0, 7)))"
    }
    $ErrorActionPreference = $previousPreference
}

# --- 1. the local model -------------------------------------------------------
# Every caller gets the builder's 16k window by default. Jarvis talks to Ollama
# through its OpenAI-style endpoint, which cannot ask for a window; without
# this the model would be reloaded each time he and a build take turns.
#
# The rest is how the server holds the model, from the builder's settings
# (.env, set in the app): flash attention and an 8-bit KV cache halve what the
# window costs, so more of a 14b fits on the card and the rest runs from RAM;
# one model at a time, so Jarvis and a build never push each other off the GPU.
# The builder starts Ollama with the same values (src/utils/Ollama.ts).
function Get-DotEnv($name) {
    $file = Join-Path $repo ".env"
    if (-not (Test-Path $file)) { return $null }
    $line = Select-String -Path $file -Pattern "^\s*$name\s*=(.*)$" | Select-Object -Last 1
    if ($line) { return $line.Matches[0].Groups[1].Value.Trim().Trim('"') }
    return $null
}
$window = Get-DotEnv "OLLAMA_NUM_CTX"
$env:OLLAMA_CONTEXT_LENGTH = if ($window) { $window } else { "16384" }
$env:OLLAMA_FLASH_ATTENTION = if ((Get-DotEnv "OLLAMA_FLASH_ATTENTION") -eq "false") { "0" } else { "1" }
$cacheType = Get-DotEnv "OLLAMA_KV_CACHE_TYPE"
$env:OLLAMA_KV_CACHE_TYPE = if ($cacheType) { $cacheType } else { "q8_0" }
$maxLoaded = Get-DotEnv "OLLAMA_MAX_LOADED_MODELS"
$env:OLLAMA_MAX_LOADED_MODELS = if ($maxLoaded) { $maxLoaded } else { "1" }
Set-LauncherStep "Starting the model server"
if (Test-GameMode) {
    Write-Step "Game mode is on: leaving the model server off (switch it off in the app)"
} elseif (Test-Held "model-server") {
    Write-Step "The model server was switched off in the Host Manager - leaving it off."
} elseif (Test-Endpoint "http://localhost:11434/api/tags") {
    Write-Good "Model server already running"
} else {
    $ollama = @(
        "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe",
        "C:\Program Files\Ollama\ollama.exe"
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1

    if ($ollama) {
        Write-Step "Starting the model server..."
        $started.ollama = Start-OllamaLogged $ollama
        if (Wait-For "http://localhost:11434/api/tags" 60 "The model server") { Write-Good "Model server ready" }
    } else {
        Write-Host "  Ollama is not installed - install it from ollama.com, then run this again." -ForegroundColor Yellow
    }
}

# --- 1b. a stable address, if Tailscale is set up -----------------------------
# Tailscale gives this machine an address that never changes, which beats a
# quick tunnel whose hostname is different on every restart.
$tailscaleIp = $null
$tailscaleExe = @(
    "C:\Program Files\Tailscale\tailscale.exe",
    "$env:LOCALAPPDATA\Tailscale\tailscale.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($tailscaleExe) {
    # Signed out or stopped, tailscale says so on stderr, and under "Stop" that
    # ended the launcher before anything had started. No address is the answer then.
    $candidate = $null
    try { $candidate = (& $tailscaleExe ip -4 2>$null | Select-Object -First 1) } catch { $candidate = $null }
    if ($candidate -and $candidate -match "^100\.") {
        $tailscaleIp = $candidate.Trim()
        if ($ForceTunnel) {
            Write-Good "Tailscale is connected ($tailscaleIp), but -ForceTunnel was asked for - using a public tunnel"
        } else {
            Write-Good "Tailscale is connected ($tailscaleIp) - using the address that never changes"
        }
    } else {
        Write-Host "  Tailscale is installed but not signed in. Run: tailscale up" -ForegroundColor Yellow
    }
}

# --- 2. the builder -----------------------------------------------------------
# Bind beyond loopback when Tailscale is present: a tailnet address cannot
# reach a server listening only on 127.0.0.1. Everything here needs an agent
# key or a login regardless of which interface it is reached on.
$bindHost = if ($tailscaleIp) { "0.0.0.0" } else { "127.0.0.1" }

# Appends rather than overwrites, so a restart does not erase the reason for it.
function Start-Api {
    Limit-Log $apiLog
    Add-Content -Path $apiLog -Value ("`n==== started {0} ====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss")) -Encoding ascii -ErrorAction SilentlyContinue
    $process = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c set HOST=$bindHost&& node node_modules\tsx\dist\cli.mjs src/server/server.ts >> `"$apiLog`" 2>&1" `
        -WorkingDirectory $repo -WindowStyle Hidden -PassThru
    return $process.Id
}

# CPU seconds used so far by the builder's node processes (tsx runs the server in a child).
function Get-ApiCpuSeconds {
    $total = 0.0
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*src/server/server.ts*" } |
        ForEach-Object { $total += ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 1e7 }
    return $total
}

function Stop-ApiProcesses {
    if ($started.api) { Stop-Process -Id $started.api -Force -ErrorAction SilentlyContinue }
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*src/server/server.ts*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if (Test-Endpoint "http://127.0.0.1:4000/api/update/check") {
    Write-Good "Builder already running"
} else {
    # Check if port 4000 is held by another application (e.g. RemoteDesk).
    # RemoteDesk supports automatic scanning (4000-4009). If we restart it after
    # Agent Builder starts, it will cleanly take port 4001 without conflict.
    $restartRemoteDeskPath = $null
    $port4000Conn = Get-NetTCPConnection -LocalPort 4000 -ErrorAction SilentlyContinue | Where-Object { $_.State -eq 'Listen' } | Select-Object -First 1
    if ($port4000Conn) {
        $blockingProc = Get-Process -Id $port4000Conn.OwningProcess -ErrorAction SilentlyContinue
        if ($blockingProc -and $blockingProc.ProcessName -eq "remotedesk") {
            Write-Step "Port 4000 was held by RemoteDesk. Shifting RemoteDesk to port 4001+..."
            $restartRemoteDeskPath = $blockingProc.Path
            Stop-Process -Id $blockingProc.Id -Force
            Start-Sleep -Seconds 1
        }
    }

    Write-Step "Starting the builder..."
    Set-LauncherStep "Starting the builder"
    $started.api = Start-Api
    $apiStartedAt = Get-Date
    if (Wait-For "http://127.0.0.1:4000/api/update/check" 90 "The builder") {
        Write-Good "Builder ready on http://127.0.0.1:4000"
        if ($restartRemoteDeskPath -and (Test-Path $restartRemoteDeskPath)) {
            Start-Process -FilePath $restartRemoteDeskPath
            Write-Good "RemoteDesk restarted (now active on port 4001+)"
        }
    } else {
        Write-Host "  Check $apiLog for what went wrong." -ForegroundColor Yellow
        if ($restartRemoteDeskPath -and (Test-Path $restartRemoteDeskPath)) {
            Start-Process -FilePath $restartRemoteDeskPath
        }
    }
}

# --- 2b. Jarvis ---------------------------------------------------------------
# Jarvis (the Second Brain assistant) runs from his own checkout of GitHub main,
# kept apart from the copy he is developed in, so work in progress there never
# takes him down. scripts/launcher/update-jarvis.ps1 pulls and rebuilds it.
$jarvisDir = if ($env:JARVIS_DIR) { $env:JARVIS_DIR } else { "E:\Services\jarvis" }
$jarvisLog = Join-Path $dataDir "jarvis.log"
$jarvisUrl = "http://127.0.0.1:3005/api/jarvis/status"
$hasJarvis = Test-Path (Join-Path $jarvisDir ".next\BUILD_ID")

function Start-Jarvis {
    Limit-Log $jarvisLog
    Add-Content -Path $jarvisLog -Value ("`n==== started {0} ====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss")) -Encoding ascii -ErrorAction SilentlyContinue
    $process = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c npx next start -p 3005 -H 127.0.0.1 >> `"$jarvisLog`" 2>&1" `
        -WorkingDirectory $jarvisDir -WindowStyle Hidden -PassThru
    return $process.Id
}

# His heartbeat: presence, project probes and keeping the model warm.
function Start-JarvisAgent {
    $process = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c node --env-file=.env scripts/jarvis-node-agent.mjs >> `"$jarvisLog`" 2>&1" `
        -WorkingDirectory $jarvisDir -WindowStyle Hidden -PassThru
    return $process.Id
}

function Stop-JarvisProcesses {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*next*start -p 3005*" -or $_.CommandLine -like "*jarvis-node-agent*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

Set-LauncherStep "Starting Jarvis"
if ($hasJarvis -and (Test-Held "jarvis")) {
    Write-Step "Jarvis was switched off in the Host Manager - leaving him off."
} elseif ($hasJarvis) {
    if (Test-Endpoint $jarvisUrl 3) {
        Write-Good "Jarvis already running"
    } else {
        Write-Step "Starting Jarvis..."
        Stop-JarvisProcesses
        $started.jarvis = Start-Jarvis
        if (Wait-For $jarvisUrl 90 "Jarvis") { Write-Good "Jarvis ready on port 3005" }
        $started.jarvisAgent = Start-JarvisAgent
    }
} else {
    Write-Step "Jarvis is not set up on this PC (no build in $jarvisDir) - skipping."
}

# The peer bridge: how Jarvis learns from the builder. Every 30 seconds it
# sends him what the builder knows (research, lessons, projects, open issues)
# and brings back what he asks for and what he knows about you
# (data/jarvis-digest.md). It runs from the builder's folder, so it reads the
# builder's .env (JARVIS_CLOUD_URL, JARVIS_PEER_KEY, AGENT_BUILDER_AGENT_KEY).
#
# It runs on its own, not as part of the builder: closing this launcher or
# stopping Agent Builder leaves it running (Jarvis still reaches the PC's model
# then), and the Host Manager, started at logon, brings it back after a reboot.
# It starts from the newest copy: the one it updated itself to
# (data\jarvis-peer-bridge.next.mjs) or the one in Jarvis's checkout here,
# whichever is newer. Starting the checkout's copy ran bridge 2 after a reboot.
$bridgeScript = Join-Path $jarvisDir "scripts\jarvis-peer-bridge.mjs"
$bridgeNext = Join-Path $dataDir "jarvis-peer-bridge.next.mjs"
$bridgeLog = Join-Path $dataDir "jarvis-bridge.log"
$envFile = Join-Path $repo ".env"

function Get-BridgeVersion($file) {
    if (-not (Test-Path $file)) { return 0 }
    $m = Select-String -Path $file -Pattern "const BRIDGE_VERSION = '(\d+)'" | Select-Object -First 1
    if ($m) { return [int]$m.Matches[0].Groups[1].Value }
    return 0
}

function Get-NewestBridge {
    $copies = @($bridgeNext, $bridgeScript) |
        ForEach-Object { [pscustomobject]@{ File = $_; Version = (Get-BridgeVersion $_) } } |
        Where-Object { $_.Version -gt 0 } |
        Sort-Object Version -Descending
    return @($copies)[0]
}

$hasBridge = ($null -ne (Get-NewestBridge)) -and (Test-Path $envFile) -and (Select-String -Path $envFile -Pattern "^AGENT_BUILDER_AGENT_KEY=." -Quiet)

function Get-JarvisBridge {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*jarvis-peer-bridge*" }
}

function Start-JarvisBridge {
    # Already running (the Host Manager may have started it): leave it. It updates itself.
    # Stopped on purpose in the Host Manager: leave it stopped.
    if ((Get-JarvisBridge) -or (Test-Held "jarvis-bridge")) { return }
    $copy = Get-NewestBridge
    if (-not $copy) { return }
    Limit-Log $bridgeLog
    Add-Content -Path $bridgeLog -Value ("`n==== started {0} (bridge {1}) ====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $copy.Version) -Encoding ascii -ErrorAction SilentlyContinue
    # A bridge that updates itself (v4+) runs under its keeper, which restarts it
    # on the newer copy Jarvis sends; an older one cannot, and runs bare.
    $supervise = if (Select-String -Path $copy.File -Pattern "--supervise" -SimpleMatch -Quiet) { " --supervise" } else { "" }
    Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c node `"$($copy.File)`"$supervise >> `"$bridgeLog`" 2>&1" `
        -WorkingDirectory $repo -WindowStyle Hidden | Out-Null
}

if ($hasBridge) {
    Start-JarvisBridge
    Write-Good "Jarvis bridge running (he learns from the builder; it keeps running when the builder stops)"
} elseif (Test-Path $bridgeScript) {
    Write-Step "Jarvis bridge not configured (no AGENT_BUILDER_AGENT_KEY in .env) - skipping."
}

# --- 3. a way in from outside -------------------------------------------------
Set-LauncherStep "Opening the way in from outside"
$address = "http://127.0.0.1:4000"
$cloudflared = Get-Command cloudflared -ErrorAction SilentlyContinue
$namedConfig = Join-Path $env:USERPROFILE ".cloudflared\config.yml"
$hasNamedSubdomain = (Test-Path $namedConfig) -and (Select-String -Path $namedConfig -Pattern "agent\.savestate\.co\.za" -Quiet)

if (-not $NoTunnel -and $cloudflared -and $hasNamedSubdomain) {
    # Custom Cloudflare Subdomain: https://agent.savestate.co.za
    # Provides permanent HTTPS address with trusted SSL that works everywhere,
    # including outside Wi-Fi and mobile networks with zero mixed content blocking.
    Write-Step "Starting Cloudflare HTTPS tunnel for agent.savestate.co.za..."
    Remove-Item $tunnelLog -ErrorAction SilentlyContinue
    $process = Start-Process -FilePath $cloudflared.Source `
        -ArgumentList "tunnel run" `
        -WindowStyle Hidden -PassThru -RedirectStandardError $tunnelLog -RedirectStandardOutput "$tunnelLog.out"
    $started.tunnel = $process.Id
    $address = "https://agent.savestate.co.za"
    [System.IO.File]::WriteAllText($urlFile, $address)
    Write-Good "Reachable worldwide at https://agent.savestate.co.za"
} elseif ($tailscaleIp -and -not $ForceTunnel) {
    $address = "http://${tailscaleIp}:4000"
    [System.IO.File]::WriteAllText($urlFile, $address)
    if (-not (Test-Endpoint "$address/api/update/check" 5)) {
        Write-Host "  The builder is running but only on this PC. Use Stop Agent Builder, then start again," -ForegroundColor Yellow
        Write-Host "  so it listens on the Tailscale address too." -ForegroundColor Yellow
    }
} elseif (-not $NoTunnel) {
    if ($cloudflared) {
        Write-Step "Opening a quick tunnel so your phone can reach this machine..."
        $quickConfig = Join-Path $dataDir "cloudflared-quick.yml"
        if (-not (Test-Path $quickConfig)) {
            Set-Content -Path $quickConfig -Value "# empty on purpose" -Encoding ascii
        }
        Remove-Item $tunnelLog -ErrorAction SilentlyContinue
        $process = Start-Process -FilePath $cloudflared.Source `
            -ArgumentList "tunnel --config `"$quickConfig`" --url http://127.0.0.1:4000 --no-autoupdate" `
            -WindowStyle Hidden -PassThru -RedirectStandardError $tunnelLog -RedirectStandardOutput "$tunnelLog.out"
        $started.tunnel = $process.Id

        $found = $null
        for ($i = 0; $i -lt 40 -and -not $found; $i++) {
            Start-Sleep -Seconds 1
            if (Test-Path $tunnelLog) {
                $match = Select-String -Path $tunnelLog -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($match) { $found = $match.Matches[0].Value }
            }
        }

        if ($found) {
            $address = $found
            [System.IO.File]::WriteAllText($urlFile, $found)
            Write-Good "Reachable from anywhere at $found"
        } else {
            Write-Host "  The tunnel did not report an address; using the local one." -ForegroundColor Yellow
            Write-Host "  See $tunnelLog" -ForegroundColor DarkGray
        }
    } else {
        Write-Host "  cloudflared is not installed, so this machine is only reachable on this network." -ForegroundColor Yellow
    }
} else {
    Remove-Item $urlFile -ErrorAction SilentlyContinue
}

# --- 4. how to connect --------------------------------------------------------
[System.IO.File]::WriteAllText($pidFile, ($started | ConvertTo-Json))

# The app is served by the builder itself from remote\out. Rebuild it when its
# source is newer than the last build, so an update shows up without a step.
$appIndex = Join-Path $repo "remote\out\index.html"
$appStale = -not (Test-Path $appIndex)
if (-not $appStale) {
    $builtAt = (Get-Item $appIndex).LastWriteTime
    $appStale = [bool](Get-ChildItem (Join-Path $repo "remote\app"), (Join-Path $repo "remote\lib") -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -gt $builtAt } | Select-Object -First 1)
}
if ($appStale) {
    Write-Step "Building the app (a minute, only after an update)..."
    Set-LauncherStep "Building the app after an update"
    $appLog = Join-Path $dataDir "app-build.log"
    & cmd.exe /c "npm --prefix remote run build > `"$appLog`" 2>&1"
    if ($LASTEXITCODE -eq 0) { Write-Good "App ready" } else { Write-Host "  The app did not build; see $appLog" -ForegroundColor Yellow }
}

if ($Open) {
    # On this PC the builder connects the app by itself; nothing to type.
    Start-Process "http://127.0.0.1:4000/"
}

if (-not $Quiet) {
    & npx tsx scripts/launcher/connect-info.ts $address
    Write-Host "  ---------------------------------------------" -ForegroundColor DarkGray
    Write-Host "  Leave this window open. Ctrl+C stops everything." -ForegroundColor Gray
    Write-Host ""
}

if ($Daemon) {
    Write-Good "Agent Builder is active in background daemon mode."
    exit 0
}

# --- 5. stay up until asked to stop -------------------------------------------
# This used to stop everything the moment the builder exited, which is the
# wrong thing for a machine left running while you are out: one crash and it
# stayed down until someone was back at the PC. Now it brings the builder and
# the model server back, waiting longer after each failure so a build that is
# broken outright cannot spin in a tight loop.
$ollamaExe = @(
    "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe",
    "C:\Program Files\Ollama\ollama.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
$backoff = @(5, 15, 30, 60, 120, 300)
$apiFailures = 0
$apiMisses = 0
# A builder still booting is not a hung one: on a disk another program is
# hammering, loading it can take minutes, and restarting it then only starts
# the load again (it looped like that). So one this launcher started gets up to
# 30 minutes to answer for the first time while its process is alive (a disk
# shared with Drive sync and SaveState took more than 10).
$apiEverUp = $false
if (-not $apiStartedAt) { $apiStartedAt = Get-Date }
$ollamaMisses = 0
$jarvisMisses = 0
$apiMissStart = $null
$apiCpuAtMiss = 0.0
$apiWaitingLogged = $false
$healthySince = Get-Date
Write-LauncherLog "Launcher watching the builder, the model server and Jarvis"
Set-LauncherStep "Running"

try {
    while ($true) {
        Start-Sleep -Seconds 15
        # One check going wrong (a log file another process holds, a process
        # that vanished mid-query) is logged and the watch goes on: an error here
        # used to end the launcher, and on its way out it stopped the builder,
        # the model server and the tunnel with it.
        try {

            # The builder: gone, or up but not answering for two minutes (a busy PC
            # slows it; restarting it then only adds a boot to the load).
            $apiAlive = $started.api -and (Get-Process -Id $started.api -ErrorAction SilentlyContinue)
            $apiAnswers = Test-Endpoint "http://127.0.0.1:4000/api/update/check" 10
            if ($apiAnswers) {
                if ($apiWaitingLogged) { Write-LauncherLog "Builder answering again after waiting on the PC" }
                $apiMisses = 0; $apiEverUp = $true; $apiMissStart = $null; $apiWaitingLogged = $false
            } else {
                if ($apiMisses -eq 0) { $apiMissStart = Get-Date; $apiCpuAtMiss = Get-ApiCpuSeconds }
                $apiMisses++
            }
            $apiBooting = $apiAlive -and -not $apiEverUp -and ((Get-Date) - $apiStartedAt).TotalMinutes -lt 30

            # Alive, silent, and hardly using the CPU: it is waiting on the disk (this PC's E: is a laptop hard drive
            # shared with downloads and sync), not hung. A restart then costs minutes of boot on that same disk and
            # interrupts every build, so it gets up to 15 minutes. One spinning the CPU without answering is hung and
            # restarts as before.
            $apiWaitingOnPc = $false
            if ($apiAlive -and -not $apiAnswers -and $apiMisses -ge 8 -and $apiMissStart) {
                $silentSeconds = ((Get-Date) - $apiMissStart).TotalSeconds
                $cpuUsed = (Get-ApiCpuSeconds) - $apiCpuAtMiss
                if ($silentSeconds -lt 900 -and $cpuUsed -lt ($silentSeconds * 0.3)) {
                    $apiWaitingOnPc = $true
                    if (-not $apiWaitingLogged) {
                        Write-LauncherLog ("Builder not answering for {0:N0}s but waiting on the PC ({1:N1}s CPU); not restarting yet" -f $silentSeconds, $cpuUsed)
                        Set-LauncherStep "Running" "the builder is waiting on the disk"
                        $apiWaitingLogged = $true
                    }
                }
            }

            if (-not $apiAnswers -and -not $apiBooting -and -not $apiWaitingOnPc -and (-not $apiAlive -or $apiMisses -ge 8)) {
                $wait = $backoff[[Math]::Min($apiFailures, $backoff.Count - 1)]
                $why = if ($apiAlive) { "stopped answering" } else { "exited" }
                Write-LauncherLog "Builder $why; restarting in ${wait}s (restart $($apiFailures + 1))"
                Set-LauncherStep "Restarting the builder" "it $why (restart $($apiFailures + 1))"
                if (-not $Quiet) { Write-Host "  The builder $why - restarting in $wait seconds." -ForegroundColor Yellow }
                Stop-ApiProcesses
                Start-Sleep -Seconds $wait
                $started.api = Start-Api
                $apiStartedAt = Get-Date
                $apiEverUp = $false
                $apiFailures++
                $apiMisses = 0
                $apiMissStart = $null
                $apiWaitingLogged = $false
                $healthySince = Get-Date
                if (Wait-For "http://127.0.0.1:4000/api/update/check" 90 "The builder") {
                    Write-LauncherLog "Builder back up"
                    Set-LauncherStep "Running"
                } else {
                    Write-LauncherLog "Builder did not come back within 90s; will try again"
                }
                continue
            }

            # Ten healthy minutes clears the slate, so the next hiccup restarts fast.
            if ($apiFailures -gt 0 -and ((Get-Date) - $healthySince).TotalMinutes -ge 10) {
                $apiFailures = 0
                Write-LauncherLog "Builder stable for 10 minutes"
            }

            # Jarvis: bring him back if he stops answering for a minute.
            # Not while update-jarvis.ps1 is rebuilding him (a flag older than 25 minutes is a crashed update).
            $jarvisUpdating = $false
            $jarvisFlag = Join-Path $dataDir "jarvis-updating.flag"
            if (Test-Path $jarvisFlag) { $jarvisUpdating = ((Get-Date) - (Get-Item $jarvisFlag).LastWriteTime).TotalMinutes -lt 25 }
            # An update still running is an update, however long a busy PC makes it take.
            if (-not $jarvisUpdating) { $jarvisUpdating = [bool](Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*update-jarvis.ps1*" }) }
            Start-HostManager

            if ($hasJarvis -and -not $jarvisUpdating -and -not (Test-Held "jarvis")) {
                if (Test-Endpoint $jarvisUrl 5) {
                    $jarvisMisses = 0
                } else {
                    $jarvisMisses++
                    if ($jarvisMisses -ge 4) {
                        Write-LauncherLog "Jarvis not answering; restarting him"
                        Stop-JarvisProcesses
                        $started.jarvis = Start-Jarvis
                        $jarvisMisses = 0
                        if (Wait-For $jarvisUrl 90 "Jarvis") { Write-LauncherLog "Jarvis back up" }
                        $started.jarvisAgent = Start-JarvisAgent
                    }
                }
            }

            # The bridge is one small process; if it has gone, start it again.
            if ($hasBridge -and -not $jarvisUpdating -and -not (Get-JarvisBridge)) {
                Write-LauncherLog "Jarvis bridge not running; starting it"
                Start-JarvisBridge
            }

            # The model server: builds, repairs and research all need it.
            # Not while game mode is on: then it is off on purpose.
            if ($ollamaExe -and -not (Test-GameMode) -and -not (Test-Held "model-server")) {
                if (Test-Endpoint "http://localhost:11434/api/tags" 5) {
                    $ollamaMisses = 0
                } else {
                    $ollamaMisses++
                    if ($ollamaMisses -ge 2) {
                        Write-LauncherLog "Model server not answering; starting it"
                        $started.ollama = Start-OllamaLogged $ollamaExe
                        $ollamaMisses = 0
                        if (Wait-For "http://localhost:11434/api/tags" 60 "The model server") { Write-LauncherLog "Model server back up" }
                    }
                }
            }
        } catch {
            Write-LauncherLog ("Watchdog check failed, carrying on: {0}" -f $_.Exception.Message)
        }
    }
} finally {
    Write-LauncherLog "Launcher stopping everything it started"
    # Closed by hand (or Ctrl+C): stopped on purpose, so the Host Manager does not start it again.
    if (-not $Daemon) { Set-Held "agent-builder" $true }
    Set-LauncherStep "Stopped"
    if (-not $Daemon) {
        if (-not $Quiet) { Write-Host "  Stopping..." -ForegroundColor Gray }
        # Not Jarvis's bridge: it runs on its own, so Jarvis keeps reaching this PC's model.
        foreach ($id in @($started.tunnel, $started.api, $started.ollama, $started.jarvis, $started.jarvisAgent)) {
            if ($id) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
        }
        # The builder runs under a cmd wrapper, so stop the node process it spawned.
        Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -like "*src/server/server.ts*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        if ($hasJarvis) { Stop-JarvisProcesses }
        Remove-Item $urlFile -ErrorAction SilentlyContinue
        Remove-Item $pidFile -ErrorAction SilentlyContinue
        if (-not $Quiet) { Write-Host "  Stopped." -ForegroundColor Gray }
    }
}
