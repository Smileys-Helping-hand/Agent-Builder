# Tests the launcher's single-instance guard without touching a running launcher (its own mutex name), then asks,
# without waiting, whether the real launcher holds its lock.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher\single-instance-test.ps1
#
# Exit 0 when every check passes.

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
. (Join-Path $here "single-instance.ps1")
$failures = 0
function Check($name, $ok) {
    if ($ok) { Write-Host "[PASS] $name" } else { Write-Host "[FAIL] $name" -ForegroundColor Red; $script:failures++ }
}

# Both files parse.
foreach ($file in "start.ps1", "single-instance.ps1") {
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $here $file), [ref]$null, [ref]$errors)
    Check "$file parses with no errors ($($errors.Count))" ($errors.Count -eq 0)
}

$name = "AgentBuilderLauncherTest-$PID"
# A first "launcher": another process that takes the lock and holds it.
$holder = Start-Process powershell -PassThru -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ". '$here\single-instance.ps1'; `$m = Enter-SingleInstance '$name'; if (`$m) { Start-Sleep 60 }"
$deadline = (Get-Date).AddSeconds(20)
$second = $true
while ((Get-Date) -lt $deadline) {
    # A second launcher must see the first and leave: $null, at once.
    $started = Get-Date
    $second = Enter-SingleInstance $name
    if (-not $second) { break }
    Exit-SingleInstance $second
    Start-Sleep -Milliseconds 300
}
Check "a second launcher sees the first and is told to leave" ($null -eq $second)
Check "it does not wait to find out" (((Get-Date) - $started).TotalMilliseconds -lt 1000)
Check "the first launcher is untouched by the second" (-not $holder.HasExited)

# The first is killed (the Host Manager's stop, a crash): its lock is abandoned and the next launcher takes it.
Stop-Process -Id $holder.Id -Force
$holder.WaitForExit(10000) | Out-Null
$next = Enter-SingleInstance $name
Check "after the first is killed, the next launcher starts (abandoned lock taken)" ($next -is [System.Threading.Mutex])

# A clean stop releases it for the one after.
Exit-SingleInstance $next
$probe = Start-Process powershell -PassThru -Wait -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ". '$here\single-instance.ps1'; if (Enter-SingleInstance '$name') { exit 0 } else { exit 3 }"
Check "after a clean stop, another launcher can start" ($probe.ExitCode -eq 0)

# The real launcher: asked, never waited on. If it were not holding its lock this process would own it until exit.
$running = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $_.CommandLine -like "*scripts\launcher\start.ps1*" }
if ($running) {
    $real = Enter-SingleInstance "AgentBuilderLauncher"
    Check "the running launcher (pid $(@($running)[0].ProcessId)) holds the lock, so a second start would leave" ($null -eq $real)
    Exit-SingleInstance $real
} else {
    Write-Host "[SKIP] no launcher is running to ask"
}

if ($failures) { Write-Host "`n$failures check(s) failed." -ForegroundColor Red; exit 1 }
Write-Host "`nAll single-instance checks passed."
exit 0
