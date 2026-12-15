// Fresh complete query parity and timing, with accessibility-only duplicate mutation.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {decodePng} from '../server/blank.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)),dir=mkdtempSync(path.join(tmpdir(),'paotui-bulk-'));
const addon=createRequire(import.meta.url)(process.env.PAOTUI_NATIVE_FILE),s=new addon.DesktopSession({advisoryVerification:false});
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),children=[];
const out={when:new Date().toISOString(),modelCalls:0,native:addon.__piNativesBuildVersion(),scope:'native fresh full-window queries; no input or cross-request tree reuse',cases:[]};
const stats=a=>{const q=(v,p)=>[...v].sort((a,b)=>a-b)[Math.ceil(v.length*p)-1];return{n:a.length,first:a[0],p50:q(a,.5),p95:q(a,.95),warm:{n:a.length-1,p50:q(a.slice(1),.5),p95:q(a.slice(1),.95)}}};
const norm=nodes=>nodes.map(({ref,...n})=>n);
async function owned(child,title){for(let i=0;i<100;i++){const w=(await s.listWindows()).find(w=>w.pid===child.pid&&w.title===title);if(w)return w;await sleep(100);}throw Error('owned fixture missing')}
async function query(target,q,bulk){process.env.PAOTUI_AX_QUERY_BULK=bulk?'1':'0';process.env.PAOTUI_AX_QUERY_REQUIRE_BULK='1';const t=performance.now();let r;try{r=await s.axQuery(target,q);}catch(e){throw Error(`query bulk=${bulk} ${JSON.stringify(q)}: ${e.message}`)}return{ms:performance.now()-t,nodes:r}}
try{
 const front=(await s.listWindows()).find(w=>w.focused)?.id;
 const title=`paotui-bulk-${process.pid}`,control=path.join(dir,'command'),state=path.join(dir,'state');
 const child=spawn('powershell.exe',['-NoProfile','-STA','-File',path.join(here,'fixtures/bulk-form.ps1'),'-Title',title,'-Control',control,'-State',state],{stdio:'ignore',windowsHide:true});children.push(child);
 const win=await owned(child,title);await sleep(500);
 const windows=[['winforms',win]];
 const cache=path.join(homedir(),'.nuget/packages/microsoft.web.webview2'),sdk=readdirSync(cache).map(v=>path.join(cache,v)).find(v=>existsSync(path.join(v,'lib/net462/Microsoft.Web.WebView2.WinForms.dll')));
 const webtitle=title+'-web',web=spawn('powershell.exe',['-NoProfile','-STA','-File',path.join(here,'scorecard-webview2.ps1'),'-NoActivate','-Title',webtitle,'-Page',pathToFileURL(path.join(here,'fixtures/speed.html')).href+'#draft','-Profile',path.join(dir,'web'),'-Sdk',sdk],{stdio:'ignore',windowsHide:true});children.push(web);
 windows.push(['webview2',await owned(web,webtitle)]);await sleep(2000);
 for(const [kind,w] of windows){
  const target=String(w.id),queries=[{limit:5000},{role:'button',limit:5000},{role:'textfield',limit:5000},{role:'checkbox',limit:5000},{title:kind==='winforms'?'Row':'Save',limit:5000}];
  for(const q of queries){const old=[],bulk=[];let count;
   for(let i=0;i<10;i++){const a=await query(target,q,false),b=await query(target,q,true);assert.deepEqual(norm(b.nodes),norm(a.nodes),`${kind} ${JSON.stringify(q)}`);old.push(a.ms);bulk.push(b.ms);count=a.nodes.length;}
   out.cases.push({kind,query:q,count,parity:true,walk:stats(old),bulk:stats(bulk)});
  }
 }
 const target=String(win.id),q={role:'button',title:'Needle',limit:5000};
 assert.equal((await query(target,q,true)).nodes.length,1);
 const beforePixels=decodePng((await s.capture(target,{})).data).rgba;
 writeFileSync(control,'duplicate');for(let i=0;i<100&&readFileSync(state,'utf8')!=='duplicate';i++)await sleep(10);
 assert.equal((await query(target,q,true)).nodes.length,2);assert.equal((await query(target,q,false)).nodes.length,2);
 const afterPixels=decodePng((await s.capture(target,{})).data).rgba;
 assert.ok(beforePixels.equals(afterPixels),'accessibility-only duplicate mutation leaves pixels unchanged');
 writeFileSync(control,'reset');for(let i=0;i<100&&readFileSync(state,'utf8')!=='reset';i++)await sleep(10);
 assert.equal((await query(target,q,true)).nodes.length,1);
 out.accessibilityOnlyDuplicate={before:1,after:2,reset:1,pixelsUnchangedByMutation:true};
 out.foregroundUnchanged=(await s.listWindows()).find(w=>w.focused)?.id===front;assert.ok(out.foregroundUnchanged);
 console.log(JSON.stringify(out,null,1));const p=process.argv[process.argv.indexOf('--out')+1];if(p)writeFileSync(p,JSON.stringify(out,null,1));
}finally{await s.close();for(const c of children)try{execFileSync('taskkill.exe',['/T','/F','/PID',String(c.pid)],{stdio:'ignore',windowsHide:true});}catch{}assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir())+path.sep));try{rmSync(dir,{recursive:true,force:true});}catch{}}
