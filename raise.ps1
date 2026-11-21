# Keep the Windows Hello consent prompt visible for as long as it is alive.
#
# The prompt is hosted out-of-process by CredentialUIBroker.exe in a window of
# class "Credential Dialog Xaml Host", and it is neither topmost nor foreground --
# so an Electron app covering the screen hides it completely.
#
# v1 raised it once and exited. That was the whole bug behind "the box keeps
# getting covered": after the first raise nothing maintained topmost, so the next
# window to go topmost (the app itself, a notification, anything) buried it.
# v2 stays alive and re-asserts topmost every tick until the dialog closes.
#
# v3 adds ACTIVATION. Being visible is not enough: the dialog comes up with
# keyboard focus on "Cancel", and the fingerprint sensor only starts a capture
# session once the dialog is really active. On a machine without a touchscreen
# that means "click the box first or the sensor never samples" -- the symptom the
# owner hit on 2026-11-20. So after raising we move focus off the Cancel button:
#   step 1  one synthetic TAB (no pointer movement, cheapest)
#   step 2  if it still is not sampling, one click in the dialog's safe area
#           (upper middle, away from the buttons), pointer restored afterwards
# Input is only synthesised while the dialog is the foreground window; sending a
# stray keystroke to somebody else's window would be worse than the original bug.
#
# Focus policy: topmost is re-asserted constantly (that is what prevents being
# covered), but SetForegroundWindow is only called once, at the first raise --
# stealing keyboard focus every 300ms would fight the person using the prompt.
#
# Output lines (the host parses them):
#   RAISED=<hwnd hex> at=<unix ms>              first successful raise
#   RAISED=<hwnd hex> at=<unix ms> kept=<n>     periodic proof it is still up front
#   ACTIVATE=tab|click|skipped-not-foreground at=<unix ms>
#   GONE at=<unix ms>                           the dialog closed
#   HELD at=<unix ms> kept=<n>                  deadline reached, dialog still open
#   RAISED=none                                 never found a dialog
#
# Why "at=<unix ms>" and not a formatted date: the host used to slice the first
# 24 characters and hand them to Date.parse, which happily parsed "RAISED=1509E6"
# as a year -- so raised= was a false positive whenever the hwnd happened to look
# like a date. An integer timestamp cannot be misread.
param(
    [int]$Seconds = 25,
    [int]$IntervalMs = 300,
    [int]$ReportEveryMs = 2000,
    [ValidateSet('auto', 'tab', 'click', 'none')]
    [string]$Activate = 'auto'
)

$ErrorActionPreference = 'Continue'

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class WinRaise {
    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder s, int max);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr hWnd, int x, int y, int w, int h, bool repaint);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

    // ---- 激活相关（v3）----
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);

    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;

    const uint SWP_NOMOVE = 0x0002;
    const uint SWP_NOSIZE = 0x0001;
    const uint SWP_SHOWWINDOW = 0x0040;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    public static IntPtr Find() {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) => {
            if (!IsWindowVisible(h)) return true;
            var cls = new StringBuilder(256);
            GetClassName(h, cls, cls.Capacity);
            if (cls.ToString().IndexOf("Credential Dialog", StringComparison.OrdinalIgnoreCase) >= 0) {
                found = h;
                return false;
            }
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            try {
                if (System.Diagnostics.Process.GetProcessById((int)pid).ProcessName
                        .IndexOf("CredentialUIBroker", StringComparison.OrdinalIgnoreCase) >= 0) {
                    found = h;
                    return false;
                }
            } catch {}
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static bool IsAlive(IntPtr hWnd) {
        return hWnd != IntPtr.Zero && IsWindow(hWnd);
    }

    // Topmost only: keeps the dialog above everything without moving focus.
    public static void KeepTopmost(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
    }

    public static bool IsForeground(IntPtr hWnd) {
        return hWnd != IntPtr.Zero && GetForegroundWindow() == hWnd;
    }

    // One Tab keystroke: moves focus off the default "Cancel" button so the
    // dialog becomes active and the sensor starts a capture session. No pointer
    // movement, so it cannot click anything by accident.
    public static void TapTab() {
        keybd_event(0x09, 0x0F, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(40);
        keybd_event(0x09, 0x0F, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }

    // Last resort: a single click in the dialog's upper-middle area, away from
    // the buttons, with the pointer put back where the person left it.
    public static bool ClickSafeArea(IntPtr hWnd) {
        RECT r;
        if (!GetWindowRect(hWnd, out r)) return false;
        int w = r.Right - r.Left, h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0) return false;
        int x = r.Left + (w / 2);
        int y = r.Top + (int)(h * 0.35);

        POINT before;
        bool haveBefore = GetCursorPos(out before);
        if (!SetCursorPos(x, y)) return false;
        System.Threading.Thread.Sleep(30);
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(30);
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
        if (haveBefore) {
            System.Threading.Thread.Sleep(30);
            SetCursorPos(before.X, before.Y);
        }
        return true;
    }

    public static bool Raise(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        ShowWindow(hWnd, 9); // SW_RESTORE

        // The broker reuses one window across prompts, so a window another tool
        // parked off-screen stays parked: raising it would just focus something
        // nobody can see. Put it back on the desktop first.
        RECT r;
        if (GetWindowRect(hWnd, out r)) {
            bool offscreen = r.Left < -1000 || r.Top < -1000 || r.Right < 0 || r.Bottom < 0;
            if (offscreen) {
                int w = r.Right - r.Left, h = r.Bottom - r.Top;
                if (w <= 0 || h <= 0) { w = 520; h = 420; }
                int x = Math.Max(80, (GetSystemMetrics(0) - w) / 2);
                int y = Math.Max(80, (GetSystemMetrics(1) - h) / 2);
                MoveWindow(hWnd, x, y, w, h, true);
            }
        }

        // Topmost first: this is what makes it visible even if Windows refuses
        // to hand us the foreground (our own app currently owns it).
        SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        BringWindowToTop(hWnd);

        bool ok = SetForegroundWindow(hWnd);
        if (!ok) {
            // Foreground lock: temporarily join the input queue of the thread
            // that owns the dialog, then try again.
            uint pid;
            uint tid = GetWindowThreadProcessId(hWnd, out pid);
            uint mine = GetCurrentThreadId();
            if (AttachThreadInput(mine, tid, true)) {
                BringWindowToTop(hWnd);
                SetForegroundWindow(hWnd);
                AttachThreadInput(mine, tid, false);
            }
        }
        return true;
    }
}
'@

function Now-Ms { [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }

$deadline = (Get-Date).AddSeconds($Seconds)

$hwnd = [IntPtr]::Zero
while ((Get-Date) -lt $deadline -and $hwnd -eq [IntPtr]::Zero) {
    $hwnd = [WinRaise]::Find()
    if ($hwnd -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds $IntervalMs }
}

if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output 'RAISED=none'
    exit 1
}

[void][WinRaise]::Raise($hwnd)
$hex = $hwnd.ToString('X')
Write-Output ("RAISED=" + $hex + " at=" + (Now-Ms))

$kept = 0
$elapsedMs = 0
$lastReport = 0

# ---- 激活（v3）----
# 光标默认停在「取消」上，传感器要等对话框真正激活才开始采样。
# 没有触摸屏的机器上，这就是"必须先点一下"的那个坑。
$activateStep = if ($Activate -eq 'none') { 'done' } else { 'tab' }
$lastActivateAt = 0
$foregroundSkipped = $false

while ((Get-Date) -lt $deadline) {
    if (-not [WinRaise]::IsAlive($hwnd)) {
        Write-Output ("GONE at=" + (Now-Ms))
        exit 0
    }
    [void][WinRaise]::KeepTopmost($hwnd)
    $kept++
    $elapsedMs += $IntervalMs

    # 只在前台时合成输入：万一焦点不在这框上，按出去的 Tab 会落到别人窗口里。
    if ($activateStep -ne 'done' -and $elapsedMs -ge 400 -and ($elapsedMs - $lastActivateAt) -ge 1200) {
        if ([WinRaise]::IsForeground($hwnd)) {
            $lastActivateAt = $elapsedMs
            $foregroundSkipped = $false
            if ($activateStep -eq 'tab') {
                [WinRaise]::TapTab()
                Write-Output ("ACTIVATE=tab at=" + (Now-Ms))
                $activateStep = if ($Activate -eq 'tab') { 'done' } else { 'click' }
            } elseif ($activateStep -eq 'click') {
                [void][WinRaise]::ClickSafeArea($hwnd)
                Write-Output ("ACTIVATE=click at=" + (Now-Ms))
                $activateStep = 'done'
            }
        } else {
            if (-not $foregroundSkipped) {
                $foregroundSkipped = $true
                Write-Output ("ACTIVATE=skipped-not-foreground at=" + (Now-Ms))
            }
            [void][WinRaise]::Raise($hwnd)
        }
    }

    if ($elapsedMs - $lastReport -ge $ReportEveryMs) {
        $lastReport = $elapsedMs
        Write-Output ("RAISED=" + $hex + " at=" + (Now-Ms) + " kept=" + $kept)
    }
    Start-Sleep -Milliseconds $IntervalMs
}

Write-Output ("HELD at=" + (Now-Ms) + " kept=" + $kept)
