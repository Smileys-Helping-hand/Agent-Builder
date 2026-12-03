# One launcher at a time: a named mutex, held for the life of the process.
#
# Enter-SingleInstance returns the mutex when this process now owns it, or $null when another live process does.
# It never waits. A mutex left behind by a process that was killed comes back "abandoned": that counts as owning it,
# so a launcher stopped by the Host Manager (or a crash) never blocks the next one. Windows releases it when the
# owning process exits, however it exits; Exit-SingleInstance releases it early on a clean stop.
#
# Global\ is tried first (one launcher across sessions: logon task and a Host Manager start); a process that may not
# create global objects falls back to Local\ (this session only).

function Enter-SingleInstance([string]$Name) {
    foreach ($scope in "Global", "Local") {
        $mutex = $null
        try { $mutex = New-Object System.Threading.Mutex($false, "$scope\$Name") } catch { continue }
        $owned = $false
        try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
        if ($owned) { return $mutex }
        $mutex.Dispose()
        return $null
    }
    # Neither scope could be created: do not stop the launcher over it (it ran without a guard before).
    return [pscustomobject]@{ Unguarded = $true }
}

function Exit-SingleInstance($Mutex) {
    if ($Mutex -is [System.Threading.Mutex]) {
        try { $Mutex.ReleaseMutex() } catch { }
        $Mutex.Dispose()
    }
}
