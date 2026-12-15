// Native capture comparison on two disposable, non-activating owned windows.
// No display capture and no pixels written to disk. Usage: --out <json>.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decodePng } from '../server/blank.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const addon = createRequire(import.meta.url)(process.env.PAOTUI_BENCH_NATIVE ?? process.env.PAOTUI_NATIVE_FILE);
const session = new addon.DesktopSession();
const dir = mkdtempSync(path.join(tmpdir(), 'paotui-capture-'));
const cache = path.join(homedir(), '.nuget/packages/microsoft.web.webview2');
const sdk = readdirSync(cache).map(v => path.join(cache, v)).find(v => existsSync(path.join(v, 'lib/net462/Microsoft.Web.WebView2.WinForms.dll')));
const children = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stats = values => {
 const a = [...values].sort((a,b) => a-b);
 return { n:a.length, first:values[0], warmP50:a.length>1 ? [...values.slice(1)].sort((a,b)=>a-b)[Math.floor((a.length-2)/2)] : undefined, p50:a[Math.ceil(a.length*.5)-1], p95:a[Math.ceil(a.length*.95)-1] };
};
async function fixture(mode) {
 const title = `paotui-capture-${process.pid}-${mode}`;
 const page = pathToFileURL(path.join(here, 'fixtures/speed.html')).href + '#' + mode;
 const child = spawn('powershell.exe', ['-NoProfile','-STA','-File',path.join(here,'scorecard-webview2.ps1'),'-NoActivate','-Title',title,'-Page',page,'-Profile',path.join(dir,mode),'-Sdk',sdk], {stdio:'ignore', windowsHide:true});
 children.push(child);
 for (let i=0;i<100;i++) {
  const w = (await session.listWindows()).find(w => w.title===title && w.pid===child.pid);
  if (w) { await sleep(1500); return w; }
  await sleep(100);
 }
 throw new Error('owned fixture did not open');
}
const compare = (a,b) => {
 const x=decodePng(a), y=decodePng(b);
 if (x.width!==y.width || x.height!==y.height) return {sameSize:false, a:[x.width,x.height], b:[y.width,y.height]};
 let changed=0, clientChanged=0;
 for(let i=0;i<x.rgba.length;i+=4) if (x.rgba[i]!==y.rgba[i] || x.rgba[i+1]!==y.rgba[i+1] || x.rgba[i+2]!==y.rgba[i+2]) {
  changed++;
  const px=(i/4)%x.width, py=Math.floor(i/4/x.width);
  if(px>=10 && px<x.width-10 && py>=40 && py<x.height-10) clientChanged++;
 }
 return {sameSize:true, a:[x.width,x.height], b:[y.width,y.height], changedPixels:changed, clientChangedPixels:clientChanged, totalPixels:x.width*x.height};
};
const out={when:new Date().toISOString(), scope:'native calls; no model or MCP round trips'};
try {
 const win=await fixture('queue'), target=String(win.id);
 out.window={width:win.width,height:win.height};
 const front=(await session.listWindows()).find(w=>w.focused)?.id;
 const times=[];
 let poll;
 for(let i=0;i<10;i++){const t=performance.now();poll=await session.capture(target,{});times.push(performance.now()-t);}
 out.printWindow=stats(times);
 await session.wgcStart(target,{});
 const t=performance.now();
 let wgc=await session.wgcWaitFrame(target,0,2000);
 assert.ok(wgc?.png,'WGC initial PNG');
 out.wgcInitialMs=performance.now()-t;
 out.geometry={poll:[poll.width,poll.height,poll.coordinateWidth,poll.coordinateHeight],wgc:[wgc.width,wgc.height,wgc.coordinateWidth,wgc.coordinateHeight]};
 out.parity=compare(poll.data,wgc.png);
 assert.equal(out.parity.sameSize,true,'WGC must cover the same whole window');
 const original=wgc.png;
 const cover=await fixture('slow-600000');
 const command=`Add-Type -Name W -Namespace CaptureBench -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int z, uint f);'; [CaptureBench.W]::SetWindowPos([IntPtr]${Number(cover.id)},[IntPtr](-1),${win.x},${win.y},${win.width},${win.height},0x10) | Out-Null`;
 execFileSync('powershell.exe',['-NoProfile','-Command',command],{windowsHide:true});
 await sleep(1000);
 const covered=await session.capture(target,{});
 const newest=await session.wgcWaitFrame(target,0,2000);
 out.occlusion={poll:compare(poll.data,covered.data),wgc:compare(original,newest.png),pollCovered:covered.covered,wgcCovered:newest.covered};
 assert.equal(out.occlusion.poll.changedPixels,0,'cover pixels must not enter PrintWindow');
 assert.equal(out.occlusion.wgc.changedPixels,0,'cover pixels must not enter WGC');
 out.foregroundUnchanged=(await session.listWindows()).find(w=>w.focused)?.id===front;
 await session.wgcStop(target);
 const dest=process.argv[process.argv.indexOf('--out')+1];
 if(dest) writeFileSync(dest,JSON.stringify(out,null,1));
 console.log(JSON.stringify(out,null,1));
} finally {
 await session.close();
 for(const c of children) try {execFileSync('taskkill.exe',['/T','/F','/PID',String(c.pid)],{stdio:'ignore',windowsHide:true});}catch{}
 try{rmSync(dir,{recursive:true,force:true});}catch{}
}
