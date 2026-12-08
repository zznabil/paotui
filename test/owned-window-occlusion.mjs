import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const types = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Scorecard {
    public class Occlusion {
        [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
        [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
        public sealed class CentrePlacement {
            public bool overlapsCentre, hostTopmost, coverTopmost, hitsCover;
        }
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint relation);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint relation);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
        [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out int value, int size);

        protected virtual int WindowIdentity(IntPtr window, StringBuilder name) {
            int pid;
            if (GetWindowThreadProcessId(window, out pid) == 0 || GetAncestor(window, 2) != window) return 0;
            GetWindowText(window, name, name.Capacity);
            return pid;
        }

        IntPtr ExactWindow(long id, Process process, string title, string label) {
            var window = new IntPtr(id);
            var name = new StringBuilder(title.Length + 2);
            if (!process.HasExited && WindowIdentity(window, name) == process.Id && name.ToString() == title) return window;
            throw new InvalidOperationException(label + " window identity changed");
        }

        protected virtual long ExtendedStyle(IntPtr window) {
            return GetWindowLongPtr(window, -20).ToInt64();
        }

        protected virtual IntPtr RootAt(int x, int y) {
            return GetAncestor(WindowFromPoint(new Point { x = x, y = y }), 2);
        }

        protected virtual bool ContainsCentre(IntPtr window, int x, int y) {
            Rect rect;
            return GetWindowRect(window, out rect) && rect.left <= x && x < rect.right && rect.top <= y && y < rect.bottom;
        }

        static void Contains(IntPtr window, double x, double y, double width, double height, string label) {
            Rect rect;
            int cloaked;
            if (!IsWindowVisible(window) || IsIconic(window) || !IsWindowEnabled(window) ||
                DwmGetWindowAttribute(window, 14, out cloaked, 4) != 0 || cloaked != 0 || !GetWindowRect(window, out rect) ||
                rect.left > x || rect.top > y || rect.right < x + width || rect.bottom < y + height)
                throw new InvalidOperationException(label + " does not visibly contain the whole target");
        }

        static int PointAt(double start, double length, double fraction) {
            return (int)Math.Max(Math.Ceiling(start), Math.Min(Math.Ceiling(start + length) - 1, Math.Floor(start + length * fraction)));
        }

        static void RequireStarts(Process host, long hostStarted, Process cover, long coverStarted) {
            if (host.StartTime.ToUniversalTime().Ticks != hostStarted || cover.StartTime.ToUniversalTime().Ticks != coverStarted)
                throw new InvalidOperationException("Owned occlusion process start changed");
        }

        void CheckComposition(IntPtr host, IntPtr cover, double x, double y, double width, double height) {
            const long passiveTopmost = 0x08000008;
            if (GetWindow(cover, 4) != IntPtr.Zero || (ExtendedStyle(cover) & passiveTopmost) != passiveTopmost)
                throw new InvalidOperationException("Cover is not an independent, non-activating topmost window");
            Contains(host, x, y, width, height, "Composition");
            Contains(cover, x, y, width, height, "Cover");
            var fractions = new[] { 0.5, 0.125, 0.875 };
            foreach (double fy in fractions)
                foreach (double fx in fractions)
                    if (RootAt(PointAt(x, width, fx), PointAt(y, height, fy)) != cover)
                        throw new InvalidOperationException("A pointer sample does not hit the exact cover");
        }

        CentrePlacement CheckCentre(IntPtr host, IntPtr cover, int x, int y, bool requireTopmost) {
            var placement = new CentrePlacement { coverTopmost = (ExtendedStyle(cover) & 8) != 0 };
            if (requireTopmost)
                placement.overlapsCentre = ContainsCentre(host, x, y) && ContainsCentre(cover, x, y);
            else
                placement.hostTopmost = (ExtendedStyle(host) & 8) != 0;
            if (!requireTopmost || (placement.overlapsCentre && placement.coverTopmost))
                placement.hitsCover = RootAt(x, y) == cover;
            return placement;
        }

        public CentrePlacement Check(long hostId, int hostPid, long hostStarted, string hostTitle,
                                     long coverId, int coverPid, long coverStarted, string coverTitle,
                                     double x, double y, double width, double height, bool classic, bool requireTopmost) {
            SetProcessDPIAware();
            string hostLabel = classic ? "Workbook" : "Composition";
            CentrePlacement placement;
            using (var hostProcess = Process.GetProcessById(hostPid))
            using (var coverProcess = Process.GetProcessById(coverPid)) {
                RequireStarts(hostProcess, hostStarted, coverProcess, coverStarted);
                var host = ExactWindow(hostId, hostProcess, hostTitle, hostLabel);
                var cover = ExactWindow(coverId, coverProcess, coverTitle, "Cover");
                if (!classic) {
                    CheckComposition(host, cover, x, y, width, height);
                    ExactWindow(coverId, coverProcess, coverTitle, "Cover");
                    if (GetForegroundWindow() != ExactWindow(hostId, hostProcess, hostTitle, hostLabel))
                        throw new InvalidOperationException("Exact composition window does not hold foreground");
                    return null;
                }
                placement = CheckCentre(host, cover, checked((int)x), checked((int)y), requireTopmost);
            }
            // A matching HWND at the point is not evidence that the window kept its owner.
            using (var hostProcess = Process.GetProcessById(hostPid))
            using (var coverProcess = Process.GetProcessById(coverPid)) {
                RequireStarts(hostProcess, hostStarted, coverProcess, coverStarted);
                ExactWindow(hostId, hostProcess, hostTitle, hostLabel);
                ExactWindow(coverId, coverProcess, coverTitle, "Cover");
            }
            return placement;
        }
    }
}
`;

export function runOcclusionProbe(types, request, instance = "[Scorecard.Occlusion]::new()") {
	const command = `
$ErrorActionPreference = 'Stop'
$r = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
${types}
'@
$probe = ${instance}
$placement = $probe.Check($r.host.id, $r.host.pid, $r.host.started, $r.host.title,
    $r.cover.id, $r.cover.pid, $r.cover.started, $r.cover.title, $r.x, $r.y, [double]$r.width, [double]$r.height,
    [bool]$r.classic, [bool]$r.requireTopmost)
if ($r.classic) { $placement | ConvertTo-Json -Compress }
`;
	return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", command], {
		input: JSON.stringify(request), encoding: "utf8", windowsHide: true, timeout: 8_000,
	});
}

function checkPair(request, run = runOcclusionProbe) {
	const { host, cover } = request;
	assert.ok(host.pid !== cover.pid && host.id !== cover.id, "Cover must be independent of the target window");
	return run(types, request);
}

export function requireOwnedOcclusion(host, cover, { x, y, width, height }) {
	assert.ok([x, y, width, height].every(Number.isFinite) && width >= 1 && height >= 1, "Occlusion target bounds unavailable");
	checkPair({ host, cover, x, y, width, height });
}

export function probeOwnedCoverCentre(host, cover, { x, y }, { requireTopmost = true, run } = {}) {
	assert.ok(Number.isSafeInteger(x) && Number.isSafeInteger(y), "Occlusion target centre unavailable");
	return JSON.parse(checkPair({ host, cover, x, y, classic: true, requireTopmost }, run));
}
