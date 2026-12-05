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

    static int Main(string[] args) {
        try {
            var job = CreateJobObject(IntPtr.Zero, null);
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            var prefix = "workspace-agent " + args[0] + " " + args[1];
            var commandLine = Environment.CommandLine.Substring(prefix.Length).TrimStart(' ');
            var file = Encoding.UTF8.GetString(Convert.FromBase64String(args[1]));
            using (var owner = Process.GetProcessById(int.Parse(args[0]))) {
                if (owner.HasExited) return 1;
                // CREATE_NO_WINDOW needs explicit standard handles to preserve the host's pipes.
                var startup = new StartupInfo { Flags = 0x100, Stdin = GetStdHandle(-10),
                    Stdout = GetStdHandle(-11), Stderr = GetStdHandle(-12) };
                startup.Size = Marshal.SizeOf(startup);
                ProcessInfo child;
                var line = new StringBuilder("\"" + file + "\" " + commandLine);
                if (!CreateProcess(file, line, IntPtr.Zero, IntPtr.Zero, true, 0x08000000,
                        IntPtr.Zero, null, ref startup, out child))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                var ended = WaitForMultipleObjects(2, new[] { child.Process, owner.Handle }, false, uint.MaxValue);
                if (ended == 1) return 1;
                uint code;
                if (ended != 0 || !GetExitCodeProcess(child.Process, out code))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return unchecked((int)code);
            }
        } catch (Exception error) {
            Console.Error.WriteLine("Workspace agent supervisor: " + error.Message);
            return 1;
        }
    }
}
