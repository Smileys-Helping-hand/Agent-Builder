# Stop Agent Builder: the launcher, the builder and everything it started, and the memory it was using.
#
# Every way of stopping it ends here: the Stop Agent Builder shortcut, the Host Manager's Stop button (and the
# remote app's, through it), the app's own Shut down, and the launcher when its window is closed. Before
# 10 December each did part of it: the launcher was left running (its watchdog started the builder again), the
# processes the builder had started (headless browsers, previews, tests) outlived it, and the model it had loaded
# stayed in RAM and video memory.
#
#   -IncludeModel   also stop the model server (Ollama and its runners). Without it the server stays up for
#                   Jarvis, but every loaded model is unloaded, so its memory is free until something asks again.
#   -KeepLauncher   used by the launcher itself as it closes (it stops what it started first).
#   -Restart        the Host Manager's Restart: the builder comes straight back, so the loaded model, lab VMs and
#                   image engine stay.
#   -Quiet          no output (the Host Manager and the app call it in the background).

param([switch]$IncludeModel, [switch]$KeepLauncher, [switch]$Restart, [switch]$Quiet, [string]$By = "stop.ps1")

$ErrorActionPreference = "SilentlyContinue"
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $repo

function Say($text, $color = "Gray") { if (-not $Quiet) { Write-Host "  $text" -ForegroundColor $color } }
function Get-FreeMB { [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1KB) }

Say ""
Say "Stopping Agent Builder" Cyan
$freeBefore = Get-FreeMB
$stopped = 0

# Stopped on purpose, first: the Host Manager does not start it again while this runs, or after.
$holdsFile = Join-Path $repo "data\host-holds.json"
$holds = @{}
if (Test-Path $holdsFile) { try { (Get-Content $holdsFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $holds[$_.Name] = $_.Value } } catch { } }
$holds["agent-builder"] = @{ since = (Get-Date).ToString("o"); by = $By }
[System.IO.File]::WriteAllText($holdsFile, ($holds | ConvertTo-Json -Compress))

$all = @(Get-CimInstance Win32_Process)
$byId = @{}
foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
# Windows reuses process ids: a process whose parent ended long ago can name an id that now belongs to something
# else. A parent link counts only when the parent started first.
function Test-ParentLink($child) {
    $parent = $byId[[int]$child.ParentProcessId]
    return $parent -and $parent.CreationDate -and $child.CreationDate -and $parent.CreationDate -le $child.CreationDate
}
$byParent = @{}
foreach ($p in $all) {
    if (-not (Test-ParentLink $p)) { continue }
    $key = [int]$p.ParentProcessId
    if (-not $byParent.ContainsKey($key)) { $byParent[$key] = New-Object System.Collections.ArrayList }
    [void]$byParent[$key].Add($p)
}
# This script and whatever called it are never stopped (the app's Shut down and the Host Manager start it).
$keep = @{}
$cursor = $byId[[int]$PID]
while ($cursor -and -not $keep.ContainsKey([int]$cursor.ProcessId)) {
    $keep[[int]$cursor.ProcessId] = $true
    $cursor = if (Test-ParentLink $cursor) { $byId[[int]$cursor.ParentProcessId] } else { $null }
}

# A process and everything under it, from the parent links (taskkill /T would also take this script when the
# builder itself started it).
function Get-Tree([int]$rootId) {
    $ids = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue($rootId)
    $seen = @{}
    while ($queue.Count) {
        $id = [int]$queue.Dequeue()
        if ($seen.ContainsKey($id)) { continue }
        $seen[$id] = $true
        [void]$ids.Add($id)
        if ($byParent.ContainsKey($id)) { foreach ($child in $byParent[$id]) { $queue.Enqueue([int]$child.ProcessId) } }
    }
    return $ids
}
function Stop-Ids($ids) {
    $n = 0
    foreach ($id in $ids) {
        if ($keep.ContainsKey([int]$id)) { continue }
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
        if ($?) { $n++ }
    }
    return $n
}

# 1. The launcher, so its watchdog does not start the builder again. Only the launcher: it also starts Jarvis,
#    who stays running.
if (-not $KeepLauncher) {
    $launchers = $all | Where-Object { $_.Name -match '^(powershell|pwsh)\.exe$' -and $_.CommandLine -like '*scripts\launcher\start.ps1*' }
    if ((Stop-Ids @($launchers | ForEach-Object { $_.ProcessId })) -gt 0) { $stopped++; Say "Launcher stopped" }
}

# 2. The builder, with everything it started: its cmd wrapper, tsx, the server, and under it headless browsers,
#    previews, tests and installs.
$roots = $all | Where-Object {
    ($_.Name -match '^(node|cmd)\.exe$' -and ($_.CommandLine -like '*src/server/server.ts*' -or $_.CommandLine -like '*dist/bundle/server.js*' -or $_.CommandLine -like '*jarvis-peer-bridge*')) -or
    $_.Name -eq 'agent-builder-api.exe'
}
$tree = @{}
foreach ($root in $roots) { foreach ($id in (Get-Tree ([int]$root.ProcessId))) { $tree[[int]$id] = $true } }
# A model server the builder started is shared all the same (Jarvis): it is handled in step 7, not here.
foreach ($p in $all) { if ($tree.ContainsKey([int]$p.ProcessId) -and $p.Name -match '^(ollama|ollama app|llama-server|ollama_llama_server)\.exe$') { foreach ($id in (Get-Tree ([int]$p.ProcessId))) { $tree.Remove([int]$id) } } }
$n = Stop-Ids @($tree.Keys)
if ($n -gt 0) { $stopped++; Say "Builder stopped ($n processes, with what it had started)" }

# 3. What it started that outlived an earlier builder: headless browsers with the builder's own profiles.
$orphans = $all | Where-Object { $_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe' } |
    Where-Object { $_.CommandLine -match '--user-data-dir=\S*\\(ab-features-|ab-visual-profile-|ab-audit-|game-qa-|playtest-)' }
$n = Stop-Ids @($orphans | ForEach-Object { $_.ProcessId })
if ($n -gt 0) { $stopped++; Say "Closed $n leftover test browser processes" }
Get-ChildItem $env:TEMP -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(ab-features-|ab-visual-profile-|ab-audit-|game-qa-|playtest-)' } |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

# 4. The Virtual Test Lab's VMs (QEMU in WSL), if WSL is running at all: not started just to look.
$wslRunning = if ($Restart) { $null } else { (& wsl.exe -l --running -q 2>$null) -replace "`0", "" | Where-Object { $_.Trim() } }
if ($wslRunning) {
    $out = (& wsl.exe -e bash -c 'n=0; for f in /root/vmlab/run/*.pid; do [ -f "$f" ] || continue; p=$(cat "$f"); kill "$p" 2>/dev/null && n=$((n+1)); done; sleep 1; for f in /root/vmlab/run/*.pid; do [ -f "$f" ] && kill -9 "$(cat "$f")" 2>/dev/null; done; echo $n' 2>$null) -replace "`0", ""
    if ([int]("0" + ($out | Select-Object -Last 1)) -gt 0) { $stopped++; Say "Lab VMs stopped" }
}

# 5. The image engine (ComfyUI) the builder starts when it draws: it starts again by itself when next needed.
$comfy = if ($Restart) { @() } else { $all | Where-Object { $_.Name -match '^python' -and $_.CommandLine -match 'ComfyUI[\\/]main\.py' -and $_.CommandLine -match '--port 8188' } }
$comfyIds = @{}
foreach ($c in $comfy) { foreach ($id in (Get-Tree ([int]$c.ProcessId))) { $comfyIds[[int]$id] = $true } }
if ((Stop-Ids @($comfyIds.Keys)) -gt 0) { $stopped++; Say "Image engine stopped" }

# 6. The tunnel - only the builder's own. SaveState's tunnel (NexusEmuHost) serves savestate.co.za.
#    The launcher's are "tunnel run" on the default config, or the quick tunnel on data\cloudflared-quick.yml (plus
#    the pid it recorded). Any other --config is another project's (OpsNexus runs its own) and stays.
$tunnelPid = 0
try { $tunnelPid = [int](Get-Content (Join-Path $repo "data\launcher-pids.json") -Raw | ConvertFrom-Json).tunnel } catch { }
$tunnels = $all | Where-Object {
    $_.Name -eq 'cloudflared.exe' -and $_.CommandLine -notlike '*NexusEmuHost*' -and
    ($_.ProcessId -eq $tunnelPid -or $_.CommandLine -like '*cloudflared-quick.yml*' -or ($_.CommandLine -match '\btunnel\s+run\b' -and $_.CommandLine -notmatch '--config'))
}
if ((Stop-Ids @($tunnels | ForEach-Object { $_.ProcessId })) -gt 0) { $stopped++; Say "Tunnel closed" }

Remove-Item (Join-Path $repo "data\remote-url.txt") -ErrorAction SilentlyContinue
if (-not $KeepLauncher) { Remove-Item (Join-Path $repo "data\launcher-pids.json") -ErrorAction SilentlyContinue }

# 7. The model: its memory is the most the builder holds (a 14b is 10-15 GB of RAM and most of the graphics card).
if ($Restart) {
    # Coming straight back: the model stays loaded for it.
} elseif ($IncludeModel) {
    $model = $all | Where-Object { $_.Name -match '^(ollama|ollama app|llama-server|ollama_llama_server)\.exe$' }
    $ids = @{}
    foreach ($m in $model) { foreach ($id in (Get-Tree ([int]$m.ProcessId))) { $ids[[int]$id] = $true } }
    if ((Stop-Ids @($ids.Keys)) -gt 0) { $stopped++; Say "Model server stopped" }
} else {
    # The server stays (Jarvis shares it); the models leave memory, and load again when next asked.
    try {
        $loaded = @((Invoke-RestMethod -Uri "http://127.0.0.1:11434/api/ps" -TimeoutSec 4).models | ForEach-Object { $_.name })
        foreach ($name in $loaded) {
            $body = @{ model = $name; keep_alive = 0 } | ConvertTo-Json -Compress
            Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:11434/api/generate" -Body $body -ContentType "application/json" -TimeoutSec 20 | Out-Null
        }
        if ($loaded.Count) { $stopped++; Say "Unloaded $($loaded -join ', ') from memory (the model server stays up for Jarvis)" }
    } catch { }
}

if ($stopped -eq 0) {
    Say "Nothing was running."
} else {
    Start-Sleep -Seconds 2
    $freed = (Get-FreeMB) - $freeBefore
    Say ("Done. Free memory now {0:N1} GB ({1}{2:N1} GB)." -f ((Get-FreeMB) / 1024), $(if ($freed -ge 0) { "+" } else { "" }), ($freed / 1024)) Green
}
Say ""
if (-not $Quiet) { Start-Sleep -Seconds 2 }
