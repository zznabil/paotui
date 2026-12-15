// Disposable executable fixture. Runs under normal Windows application policy.
using System;using System.IO;using System.Threading;using System.Windows.Forms;using System.Drawing;
using Microsoft.Web.WebView2.WinForms;
using Timer=System.Windows.Forms.Timer;
public class QuietFixture:Form{protected override bool ShowWithoutActivation{get{return true;}}}
public class BlockingFixtureButton:Button{
 public static string Arm,State;
 protected override AccessibleObject CreateAccessibilityInstance(){return new BlockingName(this);}
 class BlockingName:Control.ControlAccessibleObject{
  public BlockingName(Button owner):base(owner){}
  public override string Name{get{if(File.Exists(BlockingFixtureButton.Arm)){File.Delete(BlockingFixtureButton.Arm);File.WriteAllText(BlockingFixtureButton.State,"wedged "+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());Thread.Sleep(15000);File.WriteAllText(BlockingFixtureButton.State,"recovered");}return "Provider wedge probe";}set{base.Name=value;}}
 }
}
public static class OwnedFixtureHost{
 // Form.SendToBack omits SWP_NOACTIVATE and activates the window; HWND_BOTTOM with
 // SWP_NOSIZE|SWP_NOMOVE|SWP_NOACTIVATE keeps a quiet fixture behind without focus.
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int cx,int cy,uint flags);
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flags);
 [System.Runtime.InteropServices.DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 static string[] args;
 static string Arg(string key){int i=Array.IndexOf(args,key);return i>=0&&i+1<args.Length?args[i+1]:null;}
 [STAThread] public static int Main(string[] input){
  args=input;Application.EnableVisualStyles();
  if(Array.IndexOf(args,"--launcher")>=0){
   using(var launcher=new Form{Text="paotui-owned-launcher-"+System.Diagnostics.Process.GetCurrentProcess().Id,ClientSize=new Size(620,130)}){
    launcher.Controls.Add(new Label{Dock=DockStyle.Fill,Text="Owned unattended acceptance launcher. Waiting for ordinary login tasks; no input or activation workaround.",AutoSize=false});
    var clock=System.Diagnostics.Stopwatch.StartNew();bool started=false;var timer=new Timer{Interval=50};PaotuiInputObserver.RecordImages=true;PaotuiInputObserver.Start();
    // The launcher lives for the whole guest run, so it records every foreground transition.
    long dumped=-1;Action dump=()=>{long n=PaotuiInputObserver.TransitionCount();if(n==dumped)return;dumped=n;File.WriteAllText("C:/results/foreground-transitions.json.tmp",PaotuiInputObserver.Transitions());if(File.Exists("C:/results/foreground-transitions.json"))File.Replace("C:/results/foreground-transitions.json.tmp","C:/results/foreground-transitions.json",null);else File.Move("C:/results/foreground-transitions.json.tmp","C:/results/foreground-transitions.json");};
    var flush=new Timer{Interval=500};flush.Tick+=(s,e)=>{try{dump();}catch{}};flush.Start();
    timer.Tick+=(s,e)=>{string snapshot=PaotuiInputObserver.Snapshot();var activity=System.Text.RegularExpressions.Regex.Match(snapshot,"\"physical\":([0-9]+)");if(!activity.Success||activity.Groups[1].Value!="0"){File.WriteAllText("C:/results/error.txt","User activity during owned launcher; validation stopped");timer.Stop();launcher.Close();return;}if(started||clock.ElapsedMilliseconds<45000)return;started=true;
     var idle=System.Text.RegularExpressions.Regex.Match(snapshot,"\"idleMs\":([0-9]+)");
     if(GetForegroundWindow()!=launcher.Handle||!snapshot.Contains("\"held\":[]")||!idle.Success||long.Parse(idle.Groups[1].Value)<5000){File.WriteAllText("C:/results/error.txt","Owned launcher admission refused; it did not hold foreground naturally or input was active; no activation retry");launcher.Close();return;}
     File.WriteAllText("C:/results/bootstrap.txt","Owned foreground launcher started controller");
     var info=new System.Diagnostics.ProcessStartInfo("C:/input/node.exe","C:/input/run.mjs"){UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true};
     var child=new System.Diagnostics.Process{StartInfo=info,EnableRaisingEvents=true};child.OutputDataReceived+=(sender,line)=>{if(line.Data!=null)File.AppendAllText("C:/results/bootstrap.log",line.Data+Environment.NewLine);};child.ErrorDataReceived+=(sender,line)=>{if(line.Data!=null)File.AppendAllText("C:/results/bootstrap.log",line.Data+Environment.NewLine);};child.Exited+=(sender,exit)=>{try{launcher.BeginInvoke(new Action(()=>launcher.Close()));}catch{}};child.Start();child.BeginOutputReadLine();child.BeginErrorReadLine();
    };launcher.Shown+=(s,e)=>{File.WriteAllText("C:/results/launcher-ready.txt","PID "+System.Diagnostics.Process.GetCurrentProcess().Id+" HWND "+launcher.Handle.ToInt64());timer.Start();};try{Application.Run(launcher);}finally{timer.Dispose();flush.Dispose();try{dump();}catch{}PaotuiInputObserver.Stop();}
   }return 0;
  }
  if(Array.IndexOf(args,"--observer")>=0){
   PaotuiInputObserver.RecordImages=Environment.GetEnvironmentVariable("PAOTUI_ISOLATED_ACCEPTANCE")=="1";PaotuiInputObserver.Start();try{Console.WriteLine("{\"type\":\"ready\"}");string line;
    while((line=Console.ReadLine())!=null){if(line=="close")break;if(line=="transitions"){Console.WriteLine(PaotuiInputObserver.Transitions());continue;}if(line.StartsWith("escape ")){var p=line.Split(' ');PaotuiInputObserver.InjectEscape(long.Parse(p[1]),uint.Parse(p[2]),long.Parse(p[3]));}string snapshot=PaotuiInputObserver.Snapshot();if(Environment.GetEnvironmentVariable("PAOTUI_ISOLATED_ACCEPTANCE")=="1"){var match=System.Text.RegularExpressions.Regex.Match(snapshot,"\"pid\":([0-9]+)");string image="unavailable",started="";try{var proc=System.Diagnostics.Process.GetProcessById(int.Parse(match.Groups[1].Value));image=proc.ProcessName;started=proc.StartTime.ToUniversalTime().Ticks.ToString();}catch{}var hm=System.Text.RegularExpressions.Regex.Match(snapshot,"\"foreground\":\"([0-9]+)\"");var handle=new IntPtr(long.Parse(hm.Groups[1].Value));var nativeRoot=GetAncestor(handle,2);var root=GetAncestor(handle,3);uint rootPid;GetWindowThreadProcessId(root,out rootPid);snapshot=snapshot.Substring(0,snapshot.Length-1)+",\"image\":\""+image.Replace("\\","\\\\").Replace("\"","\\\"")+"\",\"started\":\""+started+"\",\"root\":\""+root.ToInt64()+"\",\"rootPid\":"+rootPid+",\"nativeRoot\":\""+nativeRoot.ToInt64()+"\"}";}Console.WriteLine(snapshot);}
   }catch(Exception failure){Console.Error.WriteLine(failure.Message);return 1;}finally{PaotuiInputObserver.Stop();}return 0;
  }
  bool wedge=Array.IndexOf(args,"--wedge")>=0,quiet=wedge||Array.IndexOf(args,"-NoActivate")>=0;
  using(Form form=quiet?(Form)new QuietFixture():new Form()){
   form.Text=Arg("-Title");form.StartPosition=FormStartPosition.Manual;form.Location=new Point(30,30);form.ClientSize=new Size(620,360);
   if(wedge){BlockingFixtureButton.Arm=Arg("-ArmFile");BlockingFixtureButton.State=Arg("-StateFile");var b=new BlockingFixtureButton{Text="Owned provider probe; never sends messages"};b.SetBounds(10,20,390,40);form.Controls.Add(b);string keys=Arg("-KeysFile");int count=0;if(keys!=null){File.WriteAllText(keys,"0");form.KeyPreview=true;form.KeyDown+=(s,e)=>File.WriteAllText(keys,(++count).ToString());}File.WriteAllText(BlockingFixtureButton.State,"ready");Application.Run(form);return 0;}
   using(var web=new WebView2()){
    web.CreationProperties=new CoreWebView2CreationProperties{UserDataFolder=Arg("-Profile"),BrowserExecutableFolder=Environment.GetEnvironmentVariable("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"),AdditionalBrowserArguments="--force-renderer-accessibility --enable-features=UiaProvider --disable-renderer-backgrounding --disable-backgrounding-occluded-windows"};
    web.Dock=DockStyle.Fill;form.Controls.Add(web);
    string readyFile=Arg("-ReadyFile"),controlFile=Arg("-ControlFile"),stateFile=Arg("-StateFile");
    Button ready=null;Timer cue=null;
    if(readyFile!=null){form.ClientSize=new Size(620,410);form.Padding=new Padding(0,45,0,0);ready=new Button{Text="Begin approved Paotui validation; then leave input untouched"};ready.SetBounds(5,5,605,35);ready.Click+=(s,e)=>{File.WriteAllText(readyFile,"started");ready.Enabled=false;};form.Controls.Add(ready);ready.BringToFront();}
    string returnFile=Arg("-ReturnFile");if(returnFile!=null)PaotuiInputObserver.Start();
    Action cooperativeReturn=()=>{if(returnFile==null||!File.Exists(returnFile))return;string request=File.ReadAllText(returnFile);File.Delete(returnFile);var p=request.Split(' ');var previous=new IntPtr(long.Parse(p[0]));uint previousPid;GetWindowThreadProcessId(previous,out previousPid);var current=GetForegroundWindow();string state=PaotuiInputObserver.Snapshot();bool eligible=GetAncestor(current,2)==form.Handle&&IsWindow(previous)&&previousPid==uint.Parse(p[1])&&GetAncestor(previous,2)==previous&&state.Contains("\"physical\":0,")&&state.Contains("\"held\":[]");bool accepted=false;if(eligible&&previous!=form.Handle)accepted=SetForegroundWindow(previous);File.WriteAllText(returnFile+".result","{\"cooperative\":true,\"at\":"+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+",\"caller\":"+System.Diagnostics.Process.GetCurrentProcess().Id+",\"eligible\":"+eligible.ToString().ToLowerInvariant()+",\"accepted\":"+accepted.ToString().ToLowerInvariant()+",\"previous\":\""+previous.ToInt64()+"\",\"before\":\""+current.ToInt64()+"\",\"after\":\""+GetForegroundWindow().ToInt64()+"\"}");};
    web.CoreWebView2InitializationCompleted+=(s,e)=>{if(!e.IsSuccess){Console.Error.WriteLine("Owned WebView2 initialization failed: "+e.InitializationException);form.Close();return;}
     string identity=Arg("-IdentityFile");if(identity!=null){Action update=()=>{var rows=new System.Collections.Generic.List<string>();foreach(var info in web.CoreWebView2.Environment.GetProcessInfos())try{var proc=System.Diagnostics.Process.GetProcessById(info.ProcessId);rows.Add("{\"pid\":"+proc.Id+",\"started\":\""+proc.StartTime.ToUniversalTime().Ticks+"\"}");}catch{}File.WriteAllText(identity+".tmp","{\"pid\":"+System.Diagnostics.Process.GetCurrentProcess().Id+",\"id\":\""+form.Handle.ToInt64()+"\",\"webview\":["+string.Join(",",rows)+"]}");if(File.Exists(identity))File.Replace(identity+".tmp",identity,null);else File.Move(identity+".tmp",identity);};update();web.CoreWebView2.Environment.ProcessInfosChanged+=(sender,changed)=>update();}
     if(stateFile!=null||returnFile!=null)web.CoreWebView2.WebMessageReceived+=(sender,message)=>{if(message.Source.StartsWith("file:")){string body=message.WebMessageAsJson;if(body.Contains("cooperative-done")){cooperativeReturn();return;}string keys=Arg("-KeysFile");if(body.Contains("key-count")){if(keys!=null)File.WriteAllText(keys,body);}else if(stateFile!=null)File.WriteAllText(stateFile,body);}};};
    web.NavigationCompleted+=(s,e)=>{if(!e.IsSuccess){Console.Error.WriteLine("Owned WebView2 navigation failed: "+e.WebErrorStatus);form.Close();}};
    if(controlFile!=null&&ready!=null){cue=new Timer{Interval=50};cue.Tick+=(s,e)=>{if(File.Exists(controlFile))ready.Text=File.ReadAllText(controlFile);};cue.Start();}
    form.Shown+=(s,e)=>{web.Source=new Uri(Arg("-Page"));if(quiet)SetWindowPos(form.Handle,new IntPtr(1),0,0,0,0,0x13);};try{Application.Run(form);}finally{if(cue!=null)cue.Dispose();if(returnFile!=null)PaotuiInputObserver.Stop();}
   }
  }return 0;
 }
}
