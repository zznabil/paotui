param([Parameter(Mandatory=$true)][uint32]$RootPid)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public sealed class ScorecardProcessJob : IDisposable {
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, IntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int type, ref PortAssociation data, int length);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(IntPtr job, int type, IntPtr data, int length, out int returned);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr data, uint timeout);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct PortAssociation { public IntPtr key, port; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long user, kernel, periodUser, periodKernel;
        public uint faults, total, active, terminated;
    }
    public sealed class Inventory {
        public uint total, active;
        public uint[] members, admissions;
    }

    private IntPtr job, port;
    private readonly List<uint> admissions = new List<uint>();

    public ScorecardProcessJob(uint rootPid) {
        try {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
            port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
            if (port == IntPtr.Zero) throw new Win32Exception();
            var association = new PortAssociation { key = new IntPtr(1), port = port };
            if (!SetInformationJobObject(job, 7, ref association, Marshal.SizeOf(typeof(PortAssociation)))) throw new Win32Exception();
            // PROCESS_SET_QUOTA | PROCESS_TERMINATE are required for assignment.
            var root = OpenProcess(0x101, false, rootPid);
            if (root == IntPtr.Zero) throw new Win32Exception();
            try {
                if (!AssignProcessToJobObject(job, root)) throw new Win32Exception();
            } finally { CloseHandle(root); }
        } catch {
            Dispose();
            throw;
        }
    }

    public Inventory Snapshot() {
        var buffer = Marshal.AllocHGlobal(8 + 4096 * IntPtr.Size);
        try {
            int returned;
            if (!QueryInformationJobObject(job, 1, buffer, Marshal.SizeOf(typeof(Accounting)), out returned)) throw new Win32Exception();
            var counts = (Accounting)Marshal.PtrToStructure(buffer, typeof(Accounting));
            if (!QueryInformationJobObject(job, 3, buffer, 8 + 4096 * IntPtr.Size, out returned)) throw new Win32Exception();
            var members = new uint[Marshal.ReadInt32(buffer, 4)];
            for (int i = 0; i < members.Length; i++) members[i] = (uint)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
            uint message;
            IntPtr key, data;
            while (GetQueuedCompletionStatus(port, out message, out key, out data, 0)) {
                if (message == 6) admissions.Add((uint)data.ToInt64()); // JOB_OBJECT_MSG_NEW_PROCESS
            }
            return new Inventory { total = counts.total, active = counts.active, members = members, admissions = admissions.ToArray() };
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    public void Dispose() {
        if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
        if (port != IntPtr.Zero) { CloseHandle(port); port = IntPtr.Zero; }
    }
}
'@

$job = [ScorecardProcessJob]::new($RootPid)
try {
    @{status='ready'; pid=$PID; started=(Get-Process -Id $PID).StartTime.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json -Compress
    while ($null -ne [Console]::ReadLine()) {
        $view = $job.Snapshot()
        $live = foreach ($member in $view.members) {
            if ($member -eq $RootPid) { continue }
            $process = Get-Process -Id $member -ErrorAction SilentlyContinue
            if (!$process) { continue }
            # The member can exit after Get-Process. Job accounting still records it.
            $started = $process.StartTime
            if ($null -eq $started) { continue }
            @{pid=$member; started=$started.ToUniversalTime().Ticks.ToString(); name=$process.ProcessName;
                titles=@($process.MainWindowTitle | Where-Object { $_ })}
        }
        @{status='inventory'; total=$view.total; active=$view.active; rootPresent=$view.members -contains $RootPid;
            admissions=$view.admissions; live=@($live | Where-Object { $_ })} | ConvertTo-Json -Depth 4 -Compress
    }
} finally { $job.Dispose() }
