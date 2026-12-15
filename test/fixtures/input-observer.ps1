# Read-only physical-input metadata for an owner-attended fixture session.
# Records counters, Escape count and held states, never typed text or pointer coordinates.
$ErrorActionPreference='Stop'
if ($env:PAOTUI_OBSERVER_ASSEMBLY) {
 Add-Type -Path $env:PAOTUI_OBSERVER_ASSEMBLY
} else {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
public static class PaotuiInputObserver {
 delegate IntPtr Hook(int code,IntPtr message,IntPtr data);
 static Hook keyboard=Keyboard,mouse=Mouse;
 static IntPtr kh,mh;
 static Thread thread;
 static uint threadId;
 static ManualResetEvent ready=new ManualResetEvent(false);
 static long physical,escapes,injectedKeys;
 static int failure;
 // Foreground transitions as Windows reports them, for at-failure evidence: HWND, PID,
 // class and timing only; image names only when the host opts in (isolated guests).
 public static bool RecordImages;
 delegate void WinEvent(IntPtr hook,uint ev,IntPtr hwnd,int obj,int child,uint thread,uint time);
 static WinEvent foregroundEvent=Foreground;
 static IntPtr fh;
 static readonly Queue<string> transitions=new Queue<string>();
 static long transitionCount;
 [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min,uint max,IntPtr module,WinEvent callback,uint pid,uint tid,uint flags);
 [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr h);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,System.Text.StringBuilder name,int size);
 [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flags);
 [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h,int index);
 [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long time);
 static string Quote(string v){var b=new System.Text.StringBuilder("\"");foreach(char c in v){if(c=='"'||c=='\\')b.Append('\\').Append(c);else if(c<32)b.Append("\\u").Append(((int)c).ToString("x4"));else b.Append(c);}return b.Append('"').ToString();}
 public static double Now(){long t;GetSystemTimePreciseAsFileTime(out t);return (t-116444736000000000L)/10000.0;}
 static Thread sampler;static volatile bool sampling;
 // Events can disagree with the actual foreground (a refused activation still reports one),
 // so a 2 ms sampler also records every change GetForegroundWindow itself shows.
 static void Sample(){IntPtr last=IntPtr.Zero;while(sampling){var h=GetForegroundWindow();if(h!=last){last=h;Record("sampled",h,0);}Thread.Sleep(2);}}
 static void Foreground(IntPtr hook,uint ev,IntPtr hwnd,int obj,int child,uint thread,uint time){Record("event",hwnd,time);}
 static void Record(string source,IntPtr hwnd,uint time){
  double at=Now();uint pid;GetWindowThreadProcessId(hwnd,out pid);var cls=new System.Text.StringBuilder(128);GetClassName(hwnd,cls,128);
  string image="";if(RecordImages)try{image=",\"image\":"+Quote(System.Diagnostics.Process.GetProcessById((int)pid).ProcessName);}catch{image=",\"image\":\"exited\"";}
  string row="{\"seq\":"+Interlocked.Increment(ref transitionCount)+",\"source\":\""+source+"\",\"at\":"+at.ToString("F1",System.Globalization.CultureInfo.InvariantCulture)+",\"eventTick\":"+time+",\"hwnd\":\""+hwnd.ToInt64()+"\",\"pid\":"+pid+",\"class\":"+Quote(cls.ToString())+",\"rootOwner\":\""+GetAncestor(hwnd,3).ToInt64()+"\",\"style\":"+GetWindowLong(hwnd,-16)+",\"exStyle\":"+GetWindowLong(hwnd,-20)+",\"current\":\""+GetForegroundWindow().ToInt64()+"\""+image+"}";
  lock(transitions){transitions.Enqueue(row);while(transitions.Count>512)transitions.Dequeue();}
 }
 public static long TransitionCount(){return Interlocked.Read(ref transitionCount);}
 public static string Transitions(){lock(transitions)return "{\"type\":\"transitions\",\"count\":"+Interlocked.Read(ref transitionCount)+",\"now\":"+Now().ToString("F1",System.Globalization.CultureInfo.InvariantCulture)+",\"rows\":["+string.Join(",",transitions.ToArray())+"]}";}
 [StructLayout(LayoutKind.Sequential)] struct Last {public uint size,tick;}
 [StructLayout(LayoutKind.Sequential)] struct Msg {public IntPtr hwnd;public uint message;public UIntPtr wparam;public IntPtr lparam;public uint time;public int x,y;public uint priv;}
 [DllImport("user32.dll",SetLastError=true)] static extern IntPtr SetWindowsHookEx(int id,Hook callback,IntPtr module,uint tid);
 [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
 [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h,int c,IntPtr w,IntPtr l);
 [DllImport("user32.dll")] static extern int GetMessage(out Msg m,IntPtr h,uint min,uint max);
 [DllImport("user32.dll")] static extern bool TranslateMessage(ref Msg m);
 [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Msg m);
 [DllImport("user32.dll")] static extern bool PostThreadMessage(uint t,uint m,UIntPtr w,IntPtr l);
 [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
 [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
 [DllImport("kernel32.dll")] static extern ulong GetTickCount64();
 [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Last l);
 [DllImport("user32.dll")] static extern short GetAsyncKeyState(int v);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [StructLayout(LayoutKind.Explicit,Size=40)] struct Input {
  [FieldOffset(0)] public uint type; [FieldOffset(8)] public ushort vk;
  [FieldOffset(12)] public uint flags;
 }
 [DllImport("user32.dll",SetLastError=true)] static extern uint SendInput(uint n,Input[] events,int size);
 public static void InjectEscape(long hwnd,uint expectedPid,long expectedPhysical){
  uint pid;var h=GetForegroundWindow();GetWindowThreadProcessId(h,out pid);
  if(h.ToInt64()!=hwnd||pid!=expectedPid||Interlocked.Read(ref physical)!=expectedPhysical)throw new Exception("injected Escape identity/activity refusal");
  for(int k=2;k<255;k++)if((GetAsyncKeyState(k)&0x8000)!=0)throw new Exception("injected Escape held-input refusal");
  // VK_LBUTTON may be held by the owned drag being cancelled. No synthetic hardware flag exists.
  var events=new[]{new Input{type=1,vk=27},new Input{type=1,vk=27,flags=2}};
  uint inserted=SendInput(2,events,40);
  if(inserted!=2){if(inserted==1)SendInput(1,new[]{new Input{type=1,vk=27,flags=2}},40);throw new Exception("injected Escape refused");}
 }
 static void Physical(bool escape){long n=Interlocked.Increment(ref physical);if(escape)Interlocked.Increment(ref escapes);Console.WriteLine("{\"type\":\"physical\",\"count\":"+n+",\"escape\":"+(escape?"true":"false")+"}");}
 static IntPtr Keyboard(int c,IntPtr w,IntPtr l){if(c>=0){if((Marshal.ReadInt32(l,8)&0x12)==0)Physical(Marshal.ReadInt32(l)==27&&(w.ToInt64()==0x100||w.ToInt64()==0x104));else if(w.ToInt64()==0x100||w.ToInt64()==0x104)Interlocked.Increment(ref injectedKeys);}return CallNextHookEx(kh,c,w,l);}
 static IntPtr Mouse(int c,IntPtr w,IntPtr l){if(c>=0&&(Marshal.ReadInt32(l,12)&3)==0)Physical(false);return CallNextHookEx(mh,c,w,l);}
 public static void Start(){thread=new Thread(()=>{threadId=GetCurrentThreadId();kh=SetWindowsHookEx(13,keyboard,GetModuleHandle(null),0);mh=SetWindowsHookEx(14,mouse,GetModuleHandle(null),0);if(kh==IntPtr.Zero||mh==IntPtr.Zero)failure=Marshal.GetLastWin32Error();else{fh=SetWinEventHook(3,3,IntPtr.Zero,foregroundEvent,0,0,0);if(fh==IntPtr.Zero)failure=-1;else{sampling=true;sampler=new Thread(Sample);sampler.IsBackground=true;sampler.Start();}}ready.Set();Msg m;while(failure==0&&GetMessage(out m,IntPtr.Zero,0,0)>0){TranslateMessage(ref m);DispatchMessage(ref m);}if(kh!=IntPtr.Zero)UnhookWindowsHookEx(kh);if(mh!=IntPtr.Zero)UnhookWindowsHookEx(mh);if(fh!=IntPtr.Zero)UnhookWinEvent(fh);});thread.IsBackground=true;thread.Start();if(!ready.WaitOne(2000))throw new Exception("input observer did not start");if(failure!=0)throw new Exception("input observer refused: "+failure);}
 public static string Snapshot(){var held=new List<int>();for(int k=1;k<255;k++)if((GetAsyncKeyState(k)&0x8000)!=0)held.Add(k);var last=new Last{size=8};if(!GetLastInputInfo(ref last))throw new Exception("idle state unavailable");uint pid;var h=GetForegroundWindow();GetWindowThreadProcessId(h,out pid);return "{\"type\":\"state\",\"physical\":"+Interlocked.Read(ref physical)+",\"escapes\":"+Interlocked.Read(ref escapes)+",\"injectedKeys\":"+Interlocked.Read(ref injectedKeys)+",\"idleMs\":"+unchecked((uint)GetTickCount64()-last.tick)+",\"foreground\":\""+h.ToInt64()+"\",\"pid\":"+pid+",\"held\":["+string.Join(",",held)+"]}";}
 public static void Stop(){sampling=false;if(sampler!=null)sampler.Join(500);if(thread!=null){PostThreadMessage(threadId,0x12,UIntPtr.Zero,IntPtr.Zero);thread.Join(1500);}}
}
'@
}
[PaotuiInputObserver]::Start()
try{
 [Console]::WriteLine('{"type":"ready"}')
 while($null -ne ($line=[Console]::ReadLine())){if($line -eq 'close'){break};if($line -eq 'transitions'){[Console]::WriteLine([PaotuiInputObserver]::Transitions());continue};if($line -match '^escape (\d+) (\d+) (\d+)$'){[PaotuiInputObserver]::InjectEscape([long]$Matches[1],[uint32]$Matches[2],[long]$Matches[3])};[Console]::WriteLine([PaotuiInputObserver]::Snapshot())}
}finally{[PaotuiInputObserver]::Stop()}
