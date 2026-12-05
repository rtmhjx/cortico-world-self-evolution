using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

// Join the job before starting the CLI. Only this supervisor owns the handle,
// so its exit also terminates descendants whose immediate parent is already gone.
static class WindowsAgent {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedData, Stdin, Stdout, Stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string file, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static int Main(string[] args) {
        try {
            if (args.Length < 2) {
                throw new ArgumentException("Expected owner PID and base64 executable path.");
            }
            var job = CreateJobObject(IntPtr.Zero, null);
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) {
                var err = Marshal.GetLastWin32Error();
                if (job != IntPtr.Zero) CloseHandle(job);
                throw new Win32Exception(err);
            }
            // Keep job open once assigned so KILL_ON_JOB_CLOSE fires on process exit after returning code.

            var rawLine = Environment.CommandLine;
            var prefix = "workspace-agent " + args[0] + " " + args[1];
            if (!rawLine.StartsWith(prefix, StringComparison.Ordinal) ||
                (rawLine.Length > prefix.Length && !char.IsWhiteSpace(rawLine[prefix.Length]))) {
                throw new InvalidOperationException("Unexpected supervisor command-line prefix.");
            }
            var commandLine = rawLine.Substring(prefix.Length).TrimStart();
            var file = Encoding.UTF8.GetString(Convert.FromBase64String(args[1]));
            using (var owner = Process.GetProcessById(int.Parse(args[0]))) {
                if (owner.HasExited) return 1;
                // CREATE_NO_WINDOW needs explicit standard handles to preserve the host's pipes.
                var startup = new StartupInfo { Flags = 0x100, Stdin = GetStdHandle(-10),
                    Stdout = GetStdHandle(-11), Stderr = GetStdHandle(-12) };
                startup.Size = Marshal.SizeOf(startup);
                ProcessInfo child;
                var line = new StringBuilder(commandLine.Length == 0 ? "\"" + file + "\"" : "\"" + file + "\" " + commandLine);
                if (!CreateProcess(file, line, IntPtr.Zero, IntPtr.Zero, true, 0x08000000,
                        IntPtr.Zero, null, ref startup, out child))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                try {
                    if (child.Thread != IntPtr.Zero) {
                        CloseHandle(child.Thread);
                        child.Thread = IntPtr.Zero;
                    }
                    var ended = WaitForMultipleObjects(2, new[] { child.Process, owner.Handle }, false, uint.MaxValue);
                    if (ended == 1) return 1;
                    uint code;
                    if (ended != 0 || !GetExitCodeProcess(child.Process, out code))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    return unchecked((int)code);
                } finally {
                    if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
                    if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
                }
            }
        } catch (Exception error) {
            Console.Error.WriteLine("Workspace agent supervisor: " + error.Message);
            return 1;
        }
    }
}
