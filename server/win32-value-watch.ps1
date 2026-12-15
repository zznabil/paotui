$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -ReferencedAssemblies @(
    [System.Windows.Automation.Automation].Assembly.Location,
    [System.Windows.Automation.ValuePatternIdentifiers].Assembly.Location,
    [System.Windows.Rect].Assembly.Location,
    'System.Core.dll', 'System.Management.dll'
) -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using Microsoft.Win32.SafeHandles;

// UIA hit testing sends a read-only request to Chromium's renderer. Its return
// value can come from the browser cache, so check that the renderer main thread
// performs work and returns to its wait state after the request.
sealed class RendererProbe : IDisposable
{
    const uint ThreadQueryLimitedInformation = 0x0800;
    const uint RootAncestor = 2;
    const int ProbeMs = 160;
    const int SampleMs = 8;

    [StructLayout(LayoutKind.Sequential)]
    struct Point
    {
        public int X, Y;
    }

    [DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("kernel32.dll")]
    static extern SafeWaitHandle OpenThread(uint access, bool inherit, int threadId);
    [DllImport("kernel32.dll")]
    static extern uint GetProcessIdOfThread(SafeWaitHandle thread);
    [DllImport("kernel32.dll")]
    static extern bool GetThreadTimes(SafeWaitHandle thread, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll")]
    static extern bool QueryThreadCycleTime(SafeWaitHandle thread, out ulong cycles);

    readonly Process process;
    readonly int threadId;
    readonly SafeWaitHandle handle;

    RendererProbe(Process process, int threadId, SafeWaitHandle handle)
    {
        this.process = process;
        this.threadId = threadId;
        this.handle = handle;
    }

    // Chromium runs RendererMain on its process's initial thread.
    static RendererProbe Open(int pid)
    {
        var process = Process.GetProcessById(pid);
        SafeWaitHandle first = null;
        int firstId = 0;
        long earliest = long.MaxValue;
        try
        {
            foreach (ProcessThread thread in process.Threads)
            {
                using (thread)
                {
                    var candidate = OpenThread(ThreadQueryLimitedInformation, false, thread.Id);
                    long created, exited, kernel, user;
                    if (candidate.IsInvalid || GetProcessIdOfThread(candidate) != (uint)pid ||
                        !GetThreadTimes(candidate, out created, out exited, out kernel, out user))
                    {
                        candidate.Dispose();
                        return null;
                    }
                    if (created < earliest)
                    {
                        if (first != null) first.Dispose();
                        first = candidate;
                        firstId = thread.Id;
                        earliest = created;
                    }
                    else
                    {
                        candidate.Dispose();
                        if (created == earliest) return null;
                    }
                }
            }
            if (first == null) return null;
            var renderer = new RendererProbe(process, firstId, first);
            first = null;
            process = null;
            return renderer;
        }
        finally
        {
            if (first != null) first.Dispose();
            if (process != null) process.Dispose();
        }
    }

    bool ReadIdleCycles(out ulong cycles)
    {
        cycles = 0;
        process.Refresh();
        if (process.HasExited) return false;
        foreach (ProcessThread thread in process.Threads)
        {
            using (thread)
            {
                if (thread.Id != threadId) continue;
                return thread.ThreadState == System.Diagnostics.ThreadState.Wait &&
                    thread.WaitReason == ThreadWaitReason.UserRequest &&
                    QueryThreadCycleTime(handle, out cycles);
            }
        }
        return false;
    }

    static ulong[] QuietCycles(IList<RendererProbe> renderers, Stopwatch clock, ulong[] before)
    {
        ulong[] previous = null;
        while (clock.ElapsedMilliseconds < ProbeMs)
        {
            var sample = new ulong[renderers.Count];
            bool idle = true;
            for (int i = 0; i < renderers.Count; i++)
                idle &= renderers[i].ReadIdleCycles(out sample[i]);
            if (idle && previous != null && sample.SequenceEqual(previous) &&
                (before == null || !sample.SequenceEqual(before)))
                return sample;
            previous = idle ? sample : null;
            Thread.Sleep(SampleMs);
        }
        return null;
    }

    static int Challenge(IList<RendererProbe> renderers, long hwnd, AutomationElement field)
    {
        var clock = Stopwatch.StartNew();
        var before = QuietCycles(renderers, clock, null);
        if (before == null) return -1;
        var bounds = field.Current.BoundingRectangle;
        if (bounds.IsEmpty || bounds.Width <= 0 || bounds.Height <= 0) return -1;
        var point = new Point {
            X = checked((int)(bounds.Left + bounds.Width / 2)),
            Y = checked((int)(bounds.Top + bounds.Height / 2)),
        };
        if (GetAncestor(WindowFromPoint(point), RootAncestor) != new IntPtr(hwnd)) return -1;
        var hit = AutomationElement.FromPoint(new System.Windows.Point(point.X, point.Y));
        if (hit == null || !hit.GetRuntimeId().SequenceEqual(field.GetRuntimeId())) return -1;
        var after = QuietCycles(renderers, clock, before);
        if (after == null) return -1;
        int responded = -1;
        for (int i = 0; i < renderers.Count; i++)
        {
            if (after[i] == before[i]) continue;
            if (responded >= 0 || after[i] < before[i]) return -1;
            responded = i;
        }
        return responded;
    }

    static bool IsInTopLevelDocument(AutomationElement field, long hwnd)
    {
        // A point hit can wake a parent frame independently of a blocked nested renderer.
        bool sawDocument = false;
        for (var node = field; node != null; node = TreeWalker.RawViewWalker.GetParent(node))
        {
            var current = node.Current;
            if (current.ControlType == ControlType.Document)
            {
                if (sawDocument) return false;
                sawDocument = true;
            }
            if (current.NativeWindowHandle == hwnd) return sawDocument;
        }
        return false;
    }

    public static RendererProbe Identify(long hwnd, AutomationElement field)
    {
        var candidates = new List<RendererProbe>();
        try
        {
            if (!IsInTopLevelDocument(field, hwnd)) return null;
            using (var browser = Process.GetProcessById(field.Current.ProcessId))
            using (var query = new ManagementObjectSearcher(
                "SELECT ProcessId, Name, CommandLine FROM Win32_Process WHERE ParentProcessId = " + browser.Id))
            using (var rows = query.Get())
            {
                var candidateName = browser.ProcessName + ".exe";
                foreach (ManagementObject row in rows)
                {
                    using (row)
                    {
                        if (!string.Equals(row["Name"] as string, candidateName, StringComparison.OrdinalIgnoreCase))
                            continue;
                        var command = row["CommandLine"] as string;
                        if (command == null)
                        {
                            // A child can exit between WMI's snapshot and the command-line read.
                            // An unreadable live child could still be the target renderer.
                            try { row.Get(); }
                            catch (ManagementException error)
                            {
                                if (error.ErrorCode == ManagementStatus.NotFound) continue;
                                throw;
                            }
                            var parentId = row["ParentProcessId"] as uint?;
                            var name = row["Name"] as string;
                            if (parentId == null || name == null) return null;
                            if (parentId != (uint)browser.Id || !string.Equals(name, candidateName, StringComparison.OrdinalIgnoreCase))
                                continue;
                            command = row["CommandLine"] as string;
                            if (command == null) return null;
                        }
                        if (!Regex.IsMatch(command, @"(?:^|\s)--type=renderer(?:\s|$)")) continue;
                        var renderer = Open(Convert.ToInt32(row["ProcessId"]));
                        if (renderer == null) return null;
                        candidates.Add(renderer);
                    }
                }
            }
            if (candidates.Count == 0) return null;
            int match = Challenge(candidates, hwnd, field);
            if (match < 0 || Challenge(candidates, hwnd, field) != match) return null;
            var chosen = candidates[match];
            candidates.RemoveAt(match);
            return chosen;
        }
        catch (Exception)
        {
            return null;
        }
        finally
        {
            foreach (var renderer in candidates) renderer.Dispose();
        }
    }

    public bool Responds(long hwnd, AutomationElement field)
    {
        try { return Challenge(new[] { this }, hwnd, field) == 0; }
        catch (Exception) { return false; }
    }

    public void Dispose()
    {
        handle.Dispose();
        process.Dispose();
    }
}

public sealed class ValueWatch
{
    // How long a confirmed write must hold before the final renderer check.
    // Callers that re-check the field later (guarded sequences) may pass less.
    readonly int observationMs;
    const int PollMs = 50;
    const int AxDeliveryMs = 150;
    const int FinalReadMs = 120;

    readonly string expected;
    readonly object gate = new object();
    bool sawDifferent;
    bool sawMatch;
    bool sawMatchNotification;
    bool sawTextNotification;
    bool reverted;
    bool armed;

    ValueWatch(string expected, int observationMs) { this.expected = expected; this.observationMs = observationMs; }

    static AutomationElement FindField(long hwnd, int pid, int[] id)
    {
        var root = AutomationElement.FromHandle(new IntPtr(hwnd));
        if (root == null || root.Current.ProcessId != pid) return null;
        var condition = new PropertyCondition(AutomationElement.RuntimeIdProperty, id);
        var field = root.FindFirst(TreeScope.Subtree, condition);
        if (field == null || !field.GetRuntimeId().SequenceEqual(id)) return null;
        return object.Equals(field.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true), false)
            ? field : null;
    }

    static string ReadValue(AutomationElement field)
    {
        return field.GetCurrentPropertyValue(ValuePattern.ValueProperty, true) as string;
    }

    void Observe(string value, bool notification = false)
    {
        if (value == null) return;
        lock (gate)
        {
            if (!armed) return;
            if (value != expected)
            {
                if (sawMatch) reverted = true;
                sawDifferent = true;
            }
            else if (sawDifferent)
            {
                sawMatch = true;
                if (notification) sawMatchNotification = true;
            }
        }
    }

    void OnChanged(object sender, AutomationPropertyChangedEventArgs args)
    {
        Observe(args.NewValue as string, true);
    }

    void OnTextChanged(object sender, AutomationEventArgs args)
    {
        lock (gate)
        {
            if (armed) sawTextNotification = true;
        }
    }

    string CheckFinalValue(AutomationElement field, long hwnd, int pid, int[] id)
    {
        using (var renderer = RendererProbe.Identify(hwnd, field))
        {
            if (renderer == null) return "unconfirmed";
            return ReadAfterRendererProbe(field, hwnd, pid, id, renderer);
        }
    }

    string ReadAfterRendererProbe(AutomationElement field, long hwnd, int pid, int[] id, RendererProbe renderer)
    {
        // Allow AX updates from the responsive renderer to reach the browser cache.
        for (int waited = 0; waited < AxDeliveryMs; waited += PollMs)
        {
            Thread.Sleep(PollMs);
            Observe(ReadValue(field));
            lock (gate)
            {
                if (reverted) return "reverted";
            }
        }
        if (!renderer.Responds(hwnd, field)) return "unconfirmed";

        var clock = Stopwatch.StartNew();
        var currentField = FindField(hwnd, pid, id);
        var finalValue = currentField == null ? null : ReadValue(currentField);
        Observe(finalValue);
        lock (gate)
        {
            if (reverted) return "reverted";
            return clock.ElapsedMilliseconds <= FinalReadMs && finalValue == expected ? "confirmed" : "unconfirmed";
        }
    }

    string ReadOutcome(AutomationElement field, Task<string> finish, long hwnd, int pid, int[] id)
    {
        var clock = Stopwatch.StartNew();
        long finishAt = -1;
        while (true)
        {
            var current = ReadValue(field);
            Observe(current);
            var now = clock.ElapsedMilliseconds;
            if (finishAt < 0 && finish.IsCompleted)
            {
                if (finish.Result != "verify") return "unconfirmed";
                finishAt = now;
            }

            lock (gate)
            {
                if (reverted) return "reverted";
                if (finishAt >= 0 && now - finishAt >= observationMs)
                {
                    if (current != expected) return current == null ? "unconfirmed" : "different";
                    if (!sawMatchNotification && !(expected.Length == 0 && sawDifferent && sawTextNotification))
                        return "unconfirmed";
                    break;
                }
            }
            Thread.Sleep(PollMs);
        }
        return CheckFinalValue(field, hwnd, pid, id);
    }

    public static string Run(long hwnd, int pid, int[] id, string expected, int observationMs, Task<string> finish)
    {
        var field = FindField(hwnd, pid, id);
        if (field == null) return "unconfirmed";
        var watch = new ValueWatch(expected, Math.Max(100, Math.Min(1500, observationMs)));
        AutomationPropertyChangedEventHandler handler = watch.OnChanged;
        Automation.AddAutomationPropertyChangedEventHandler(field, TreeScope.Element, handler, ValuePattern.ValueProperty);
        AutomationEventHandler textHandler = null;
        try
        {
            if (expected.Length == 0)
            {
                textHandler = watch.OnTextChanged;
                Automation.AddAutomationEventHandler(TextPattern.TextChangedEvent, field, TreeScope.Element, textHandler);
            }
            var initial = ReadValue(field);
            lock (watch.gate)
            {
                watch.sawDifferent = initial != null && initial != expected;
                watch.armed = true;
            }
            Console.WriteLine("ready");
            return watch.ReadOutcome(field, finish, hwnd, pid, id);
        }
        finally
        {
            Automation.RemoveAutomationPropertyChangedEventHandler(field, handler);
            if (textHandler != null)
                Automation.RemoveAutomationEventHandler(TextPattern.TextChangedEvent, field, textHandler);
        }
    }
}
// The warm host's only stdin reader. Requests run one at a time on a worker task;
// "verify" or "cancel" lines finish the current watch, so a cancelled or early
// watch never leaves a reader behind that could take the next request.
// Request line: watch<TAB>hwnd<TAB>pid<TAB>id,id<TAB>observeMs<TAB>base64(UTF-8 expected value)
public static class WatchHost
{
    public static void Serve()
    {
        var gate = new object();
        TaskCompletionSource<string> finish = null;
        Task current = null;
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            if (line == "verify" || line == "cancel")
            {
                lock (gate) { if (finish != null) finish.TrySetResult(line); }
                continue;
            }
            var parts = line.Split('\t');
            if (parts.Length != 6 || parts[0] != "watch") continue;
            if (current != null && !current.IsCompleted)
            {
                lock (gate) { if (finish != null) finish.TrySetResult("cancel"); }
                current.Wait(5000);
            }
            var tcs = new TaskCompletionSource<string>();
            lock (gate) finish = tcs;
            current = Task.Run(() =>
            {
                string outcome;
                try
                {
                    var id = parts[3].Split(',').Select(int.Parse).ToArray();
                    var expected = System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(parts[5]));
                    outcome = ValueWatch.Run(long.Parse(parts[1]), int.Parse(parts[2]), id, expected, int.Parse(parts[4]), tcs.Task);
                }
                catch { outcome = "unconfirmed"; }
                lock (gate) { if (finish == tcs) finish = null; }
                Console.Out.WriteLine(outcome);
                Console.Out.Flush();
            });
        }
        lock (gate) { if (finish != null) finish.TrySetResult("cancel"); }
        if (current != null) current.Wait(3000);
    }
}

'@

# A warm host: compile once, then serve watches until stdin closes (see WatchHost).
[WatchHost]::Serve()
