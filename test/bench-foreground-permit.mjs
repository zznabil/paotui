// One owner-authorised activation attempt on a disposable fixture. Never forces Windows focus.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,readdirSync,existsSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url)),dir=mkdtempSync(path.join(tmpdir(),'paotui-turn4-permit-'));
const addon=createRequire(import.meta.url)(process.env.PAOTUI_NATIVE_FILE);
const s=new addon.DesktopSession({advisoryVerification:false});
const title=`paotui-turn4-permit-${process.pid}`,sleep=ms=>new Promise(r=>setTimeout(r,ms));
const cache=path.join(homedir(),'.nuget/packages/microsoft.web.webview2');
const sdk=readdirSync(cache).map(v=>path.join(cache,v)).find(v=>existsSync(path.join(v,'lib/net462/Microsoft.Web.WebView2.WinForms.dll')));
const child=spawn('powershell.exe',['-NoProfile','-STA','-File',path.join(here,'scorecard-webview2.ps1'),'-NoActivate','-Title',title,'-Page',pathToFileURL(path.join(here,'fixtures/speed.html')).href+'#canvas','-Profile',path.join(dir,'profile'),'-Sdk',sdk],{stdio:'ignore',windowsHide:true});
const snapshot=()=>JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Q { [StructLayout(LayoutKind.Sequential)] public struct L { public uint size,tick; } [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref L l); [DllImport("kernel32.dll")] public static extern ulong GetTickCount64(); [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k); public static uint Idle(){var l=new L {size=8}; if(!GetLastInputInfo(ref l))throw new Exception("idle unavailable");return unchecked((uint)GetTickCount64()-l.tick);} }'; $held=@(1..254 | Where-Object { [Q]::GetAsyncKeyState($_) -band 0x8000 }); @{idleMs=[Q]::Idle();held=$held} | ConvertTo-Json -Compress`],{encoding:'utf8',windowsHide:true}));
const out={when:new Date().toISOString(),head:'a3b82d8479ab7c0b91c00c33a3f5a7e33cf05154',native:addon.__piNativesBuildVersion(),modelCalls:0,attempts:0};
try{
 let w;
 for(let i=0;i<100;i++){w=(await s.listWindows()).find(w=>w.pid===child.pid&&w.title===title);if(w)break;await sleep(100);}
 assert.ok(w,'owned fixture opened');await sleep(1500);
 const q=snapshot();out.precondition=q;assert.ok(q.idleMs>=5000,'user must be idle at least five seconds');assert.deepEqual(q.held,[],'no input may be held');
 const current=(await s.listWindows()).find(x=>String(x.id)===String(w.id));assert.equal(current.pid,child.pid);assert.equal(current.title,title);
 out.fixture={id:String(w.id),pid:w.pid,title};out.attempts=1;
 try{await s.raiseWindow(String(w.id));const after=(await s.listWindows()).find(w=>w.focused);assert.equal(after.pid,child.pid);assert.equal(String(after.id),String(w.id));out.activated=true;}
 catch(error){out.activated=false;out.error=String(error.message).replace(/Foreground is currently held by[^\n]*/g,'Foreground is held by an unrelated window (title omitted)');}
 console.log(JSON.stringify(out,null,1));
 const p=process.argv[process.argv.indexOf('--out')+1];if(p)writeFileSync(p,JSON.stringify(out,null,1));
}finally{await s.close();try{execFileSync('taskkill.exe',['/T','/F','/PID',String(child.pid)],{stdio:'ignore',windowsHide:true});}catch{}assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir())+path.sep));try{rmSync(dir,{recursive:true,force:true});}catch{}}
