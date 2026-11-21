# Fallback screen-lock watcher for dsh-boot-handmade.
#
# OPTIONAL: only started when BOOT_HANDMADE_LOCKWATCH=1. The primary path is
# Electron's powerMonitor; this exists for hosts where that module is not
# reachable. It is a long-lived powershell, so it is never started by default.
#
# Why LogonUI.exe: measured on this machine (2026-11-15, Win11). Three candidate
# signals were sampled across a real Win+L:
#   - input desktop (OpenInputDesktop + UOI_NAME): went ACCESS_DENIED for ~0.3s
#     at the transition, then read "Default" for the whole locked period.
#     Unusable as a steady-state signal.
#   - LockApp.exe: already running while unlocked. Not a signal at all.
#   - LogonUI.exe: 0 -> 1 at lock, 1 -> 0 at unlock, exact. This one.
#
# Prints LOCKED / UNLOCKED, one line per change, flushed immediately.
# Exits by itself when the parent process is gone, so no orphan is left behind.
param([int]$ParentPid = 0, [int]$IntervalMs = 700)

$ErrorActionPreference = 'Continue'

$previous = $null
while ($true) {
    if ($ParentPid -gt 0) {
        $alive = $null
        try { $alive = Get-Process -Id $ParentPid -ErrorAction Stop } catch { $alive = $null }
        if (-not $alive) { break }
    }

    $count = 0
    try { $count = @([System.Diagnostics.Process]::GetProcessesByName('LogonUI')).Count } catch { $count = 0 }
    $state = if ($count -gt 0) { 'LOCKED' } else { 'UNLOCKED' }

    if ($state -ne $previous) {
        [Console]::Out.WriteLine($state)
        [Console]::Out.Flush()
        $previous = $state
    }

    Start-Sleep -Milliseconds $IntervalMs
}
