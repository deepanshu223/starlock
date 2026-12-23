using System;
using System.Diagnostics;
using System.ComponentModel;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections;
using System.Web.Script.Serialization;

public static class StarlockWindowsJob {
    public sealed class Launch { public string commandLine; public string[] keys; public int parent; }
    public static int Main(string[] args) {
        try {
            if(args.Length!=1) throw new ArgumentException("Missing launch environment key");
            string json=Environment.GetEnvironmentVariable(args[0]);
            Environment.SetEnvironmentVariable(args[0],null);
            var launch=new JavaScriptSerializer().Deserialize<Launch>(json);
            return Run(launch.commandLine,launch.keys,launch.parent);
        } catch(Exception e) {
            Console.Error.WriteLine("Cannot start the Windows backend job: "+e.GetBaseException().Message);
            return 1;
        }
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Extended {
        public Limits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref Extended info, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
        public uint size; public string reserved, desktop, title;
        public uint x,y,width,height,cols,rows,attribute,flags; public ushort show,reservedSize;
        public IntPtr reservedPtr,input,output,error;
    }
    [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr process, thread; public uint pid,tid; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr ps, IntPtr ts, bool inherit, uint flags, IntPtr env, string cwd, ref Startup start, out Child child);
    [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles,bool all,uint timeout);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr p,out int exitCode);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    public static int Run(string commandLine, string[] keys, int parent) {
        // This process alone owns the unnamed handle. Exiting also reaps grandchildren
        // if the backend crashed before the hub could ask it to shut down.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        var limits = new Extended(); limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Extended))) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) throw new Win32Exception();
        var allowed=new HashSet<string>(keys,StringComparer.OrdinalIgnoreCase);
        foreach(DictionaryEntry entry in Environment.GetEnvironmentVariables()) if(!allowed.Contains((string)entry.Key))Environment.SetEnvironmentVariable((string)entry.Key,null);
        var start=new Startup(); start.size=(uint)Marshal.SizeOf(typeof(Startup));start.flags=0x100; // STARTF_USESTDHANDLES
        start.input=GetStdHandle(-10);start.output=GetStdHandle(-11);start.error=GetStdHandle(-12);
        foreach(var handle in new[]{start.input,start.output,start.error}) if(!SetHandleInformation(handle,1,1))throw new Win32Exception();
        using(var owner=Process.GetProcessById(parent)){
            var ownerHandle=owner.Handle; if(owner.HasExited)return 1;
            Child child;
            if(!CreateProcess(null,new StringBuilder(commandLine),IntPtr.Zero,IntPtr.Zero,true,0x08000000,IntPtr.Zero,null,ref start,out child))throw new Win32Exception();
            CloseHandle(child.thread);
            try{
                uint result=WaitForMultipleObjects(2,new[]{ownerHandle,child.process},false,0xffffffff);
                if(result==0)return 1;
                int code;if(result!=1 || !GetExitCodeProcess(child.process,out code))throw new Win32Exception();
                return code;
            }finally{CloseHandle(child.process);}
        }
    }
}
