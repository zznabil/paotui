// Owner-launched foreground acceptance. No automatic activation or retries.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,readdirSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {startServer,textOf} from './client.mjs';
import {inputObserver} from './input-observer.mjs';
import {connectLive} from '../scripts/live-client.mjs';
import {ownedRoot} from './owned-foreground-identity.mjs';
import {decodePng} from '../server/blank.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)),dir=mkdtempSync(path.join(tmpdir(),'paotui-owned-session-'));
const unattended=process.argv.includes('--unattended');
const ready=path.join(dir,'ready'),cue=path.join(dir,'cue'),state=path.join(dir,'state'),arm=path.join(dir,'arm'),wedgeState=path.join(dir,'wedge');
const webKeys=path.join(dir,'web-keys'),wedgeKeys=path.join(dir,'wedge-keys');
const keyCount=file=>{try{const v=readFileSync(file,'utf8');return v.startsWith('{')?JSON.parse(v).count:Number(v)}catch{return 0}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),children=[],active=new Set();
const server=startServer({PAOTUI_AUDIT_WINDOW_ONLY:'1',PAOTUI_STOP_ON_REFUSAL:'1',PAOTUI_DATA_DIR:path.join(dir,'data')});await server.init();
const observer=await inputObserver();let armed=false,stopped,expectEscape=false,physicalEscape=false,polling=false,focusTimer,socket;
const out={when:new Date().toISOString(),modelCalls:0,physicalEscape:{performed:false},cases:{}};
const json=r=>{for(const c of r.content??[])try{return JSON.parse(c.text)}catch{}};
const ownState=()=>{try{return JSON.parse(readFileSync(state,'utf8'))}catch{return null}};
function sameCountPixels(live,shot,node,win,scale){
 const pixels=r=>decodePng(Buffer.from(r.content.find(c=>c.type==='image').data,'base64'));
 const a=pixels(live),b=pixels(shot);assert.equal(a.width,b.width,'independent capture geometry');assert.equal(a.height,b.height);
 const x=Math.floor((node.x-win.x)/scale.x),y=Math.floor((node.y-win.y)/scale.y),width=Math.ceil(node.width/scale.x),height=Math.ceil(node.height/scale.y);
 assert.ok(x>=0&&y>=0&&width>0&&height>0&&x+width<=a.width&&y+height<=a.height,'count crop belongs to the owned window');
 for(let row=y;row<y+height;row++){const from=(row*a.width+x)*4;assert.deepEqual(a.rgba.subarray(from,from+width*4),b.rgba.subarray(from,from+width*4),'live count pixels equal independent post-action capture')}
 return{width,height,pixelsEqual:true};
}
const stats=a=>{const s=[...a].sort((a,b)=>a-b);return{n:a.length,first:a[0],p50:s[Math.ceil(s.length*.5)-1],p95:s[Math.ceil(s.length*.95)-1],samples:a}};
const stop=error=>{stopped??=error;for(const id of active)server.cancel(id)};
function foregroundRoot(s){const live=children.filter(c=>c.exitCode===null);return ownedRoot(s,live.map(c=>c.pin).filter(Boolean),live.flatMap(c=>{try{return[JSON.parse(readFileSync(c.identityFile,'utf8'))]}catch{return[]}}))}
observer.onPhysical(event=>{if(!armed)return;if(expectEscape&&event.escape){physicalEscape=true;stopped=Error('Physical Escape; no further input');return}if(expectEscape&&physicalEscape)return;stop(Error('User activity; stopped'))});
async function before(){if(stopped)throw stopped;if(armed){const s=await observer.snapshot();assert.ok(foregroundRoot(s),'unexpected focus');if(!active.size)assert.deepEqual(s.held,[],'held input');return s;}}
const timeline=[];
async function start(name,args){const b=await before();const startedAt=performance.now(),row={name,at:Date.now()};timeline.push(row);const job=server.start(name,args);active.add(job.id);const reply=job.reply.then(r=>{row.end=Date.now();row.error=!!r.isError;return r},e=>{row.end=Date.now();row.error=true;throw e}).finally(()=>active.delete(job.id));return{...job,reply,before:b,startedAt}}
async function call(name,args={}){const job=await start(name,args),r=await job.reply;if(armed&&!stopped){const after=foregroundRoot(await observer.snapshot()),before=foregroundRoot(job.before);assert.ok(after&&before,'hand-back identity');assert.equal(after.id,before.id,'hand-back');assert.equal(after.pid,before.pid)}if(r.isError)throw Error(textOf(r).replace(/Foreground is currently held by[^\n]*/g,'Unrelated foreground title omitted'));return{r,json:json(r),ms:performance.now()-job.startedAt}}
async function owned(child,title){for(let i=0;i<100;i++){const w=json(await server.call('list_windows',{title})).find(w=>w.pid===child.pid&&w.title===title);if(w){child.pin=w;return w}if(child.exitCode!==null)break;await sleep(100)}throw Error(`owned window did not open: ${child.fixtureError??''}`)}
async function waitState(check,timeout=2000){const until=performance.now()+timeout;while(performance.now()<until){if(stopped)throw stopped;const s=ownState();if(check(s))return s;await sleep(10)}throw Error('fixture did not confirm an effect; no replay')}
const find=async(target,q)=>(await call('ax_find',{target,...q})).json;
const phase=async(target,name)=>call('run_sequence',{target,steps:[{action:'press',find:{role:'button',title:`Fixture ${name}`,exact:true}}]});
try{
 const tag=`paotui-owned-primitives-${process.pid}`,cache=path.join(process.env.NUGET_PACKAGES??path.join(homedir(),'.nuget/packages'),'microsoft.web.webview2'),sdk=readdirSync(cache).map(v=>path.join(cache,v)).find(v=>existsSync(path.join(v,'lib/net462/Microsoft.Web.WebView2.WinForms.dll')));
 const admission=await observer.snapshot();
 if(unattended){assert.ok(admission.idleMs>=5000,'user active before startup');assert.deepEqual(admission.held,[]);observer.onPhysical(()=>stop(Error('physical activity during unattended run')))}
 const identityFile=path.join(dir,'web-identity.json');
 const child=spawn(process.env.PAOTUI_FIXTURE_EXE??'powershell.exe',[...(process.env.PAOTUI_FIXTURE_EXE?['-IdentityFile',identityFile,'-KeysFile',webKeys]:['-NoProfile','-STA','-File',path.join(here,'scorecard-webview2.ps1')]),...(unattended?[]:['-NoActivate']),'-Title',tag,'-Page',pathToFileURL(path.join(here,'fixtures/speed.html')).href+'#session','-Profile',path.join(dir,'web'),'-Sdk',sdk,'-ReadyFile',ready,'-ControlFile',cue,'-StateFile',state],{stdio:['ignore','ignore','pipe'],windowsHide:!unattended});child.identityFile=identityFile;children.push(child);
 const wedge=spawn(process.env.PAOTUI_FIXTURE_EXE??'powershell.exe',[...(process.env.PAOTUI_FIXTURE_EXE?['--wedge','-KeysFile',wedgeKeys]:['-NoProfile','-STA','-File',path.join(here,'fixtures/wedge-accessible.ps1')]),'-Title',tag+'-wedge','-ArmFile',arm,'-StateFile',wedgeState],{stdio:['ignore','ignore','pipe'],windowsHide:true});children.push(wedge);
 for(const c of children){c.fixtureError='';c.stderr?.on('data',b=>{c.fixtureError=(c.fixtureError+b).slice(-5000)})}
 const win=await owned(child,tag),ww=await owned(wedge,tag+'-wedge'),target=String(win.id);
 out.fixture={id:target,pid:win.pid,title:tag};
 console.log(`READY: select ${tag}, PID ${win.pid}, HWND ${target}; click Begin approved Paotui validation, release all input and leave it untouched. No Escape until the explicit final cue.`);
 const readyArg=process.argv.indexOf('--ready-ms');const readyMs=readyArg>=0?Math.min(600000,Number(process.argv[readyArg+1])):600000;
 const until=performance.now()+readyMs;if(!unattended)while(!existsSync(ready)){if(performance.now()>until)throw Error('readiness timeout');await sleep(100)}
 if(unattended){assert.equal((await observer.snapshot()).physical,admission.physical,'activity during startup');if(stopped)throw stopped;out.unattended=true;}
 let pad;const documentDeadline=performance.now()+10000;while(!pad){pad=(await find(target,{title:'Drawing pad',limit:1}))[0];if(pad)break;if(performance.now()>documentDeadline)throw Error('owned drawing pad did not become ready; no input sent');await sleep(100)}
 let q=await observer.snapshot();const physical=q.physical;while(q.idleMs<5000){await sleep(50);q=await observer.snapshot();assert.equal(q.physical,physical,'activity during quiet admission')}
 assert.equal(String(foregroundRoot(q)?.id),target);assert.deepEqual(q.held,[]);
 armed=true;
 focusTimer=setInterval(async()=>{if(!armed||polling||physicalEscape)return;polling=true;try{const s=await observer.snapshot();if(!foregroundRoot(s))stop(Error('unexpected foreground'))}catch(e){stop(e)}finally{polling=false}},20);
 writeFileSync(cue,'Running owned tests; leave input untouched until the final Escape cue');
 const ox=pad.x-win.x,oy=pad.y-win.y;
 // Cold pointer: one real stroke; file feedback verifies delivery before any repetition.
 const cold=await call('gesture',{target,frame:'window',kind:'strokes',strokes:[[{x:ox+20,y:oy+30},{x:ox+120,y:oy+30}]]});
 await waitState(s=>s?.type==='canvas'&&s.strokes===1);out.cases.coldPointer={ok:true,ms:cold.ms};
 const throughput=[];
 for(let i=0;i<5;i++){const n=ownState().placements;const r=await call('gesture',{target,frame:'window',kind:'place',grid:{x:ox+20,y:oy+60,cols:12,rows:2,dx:40,dy:60}});await waitState(s=>s?.type==='canvas'&&s.placements===n+24);throughput.push(r.ms)}
 out.cases.throughput={callMs:stats(throughput),verifiedPlacements:120,actionsPerSecond:stats(throughput.map(ms=>24000/ms))};
 const cancels=[],cleanupTimes=[],heldBeforeCancel=[];
 for(let i=0;i<5;i++){
  const n=ownState().strokes,t=Date.now();const job=await start('gesture',{target,frame:'window',kind:'path',speed:75,start:{x:ox+20,y:oy+100+i*15},segments:[{type:'line',x:ox+320,y:oy+100+i*15}]});
  await waitState(s=>s?.type==='pointerdown'&&s.at>=t);await sleep(150);const held=(await observer.snapshot()).held;assert.deepEqual(held,[1],'independent VK_LBUTTON must be held before cancellation');heldBeforeCancel.push(held);const c=performance.now();server.cancel(job.id);const reply=await job.reply;cancels.push(performance.now()-c);assert.equal(reply.isError,true);await waitState(s=>s?.type==='canvas'&&s.strokes===n+1);const after=await observer.snapshot();assert.deepEqual(after.held,[]);cleanupTimes.push(performance.now()-c);const a=foregroundRoot(after),b=foregroundRoot(job.before);assert.ok(a&&b);assert.equal(a.id,b.id);
 }
 out.cases.syntheticCancellation={replyMs:stats(cancels),heldCleanupObservedMs:stats(cleanupTimes),heldBeforeCancel,heldInputReleased:5,physical:false};
 await phase(target,'queue');const enters=[],enterSteps=[];
 for(let i=0;i<5;i++){const url=`https://example.test/owned-enter/${i}`;const r=await call('run_sequence',{target,steps:[{action:'focus',find:{role:'textfield',title:'URL',exact:true},expect:{focused:true}},{action:'type',find:{role:'textfield',title:'URL',exact:true},text:url,expect:{value:url}},{action:'keys',find:{role:'textfield',title:'URL',exact:true},keys:'enter',expect:{find:{title:`: ${url}`}}}]});assert.ok((await find(target,{title:url})).length);enters.push(r.ms);enterSteps.push(r.json.steps.at(-1).ms)}
 out.cases.enter={sequenceMs:stats(enters),enterStepMs:stats(enterSteps),verified:5,seed:'typed into initially empty fixture field; no value-write retry'};
 await phase(target,'tick');const live=await call('live_start',{target,stream:true});const stream=live.json.stream,frames=[];
 socket=await connectLive(stream.pipe,stream.token,h=>{if(h.type==='frame')frames.push({...h,received:Date.now()})});const digits=[];
 for(let i=0;i<5;i++){const f0=await call('live_frame',{target,image:'none',maxAgeMs:0});const sent=Date.now();const action=await call('run_sequence',{target,steps:[{action:'press',find:{role:'button',title:'Bump',exact:true},expect:{find:{title:`Count ${i+1}`,exact:true}}}]});const f=await call('live_frame',{target,image:'full',maxAgeMs:0});assert.ok(f.json.seq>f0.json.seq);assert.ok(f.json.inputSeq>f0.json.inputSeq);assert.ok(f.json.confirmedInputSeq>=f.json.inputSeq);assert.equal(f.json.freshSinceInput,true);const freshAt=Date.now();const node=(await find(target,{title:`Count ${i+1}`,exact:true}))[0];assert.ok(node);await sleep(300);const silent=await call('live_frame',{target,image:'none',maxAgeMs:0});if(silent.json.seq!==f.json.seq){const extra=await call('live_frame',{target,image:'none',maxAgeMs:0}).catch(()=>undefined);throw Error(`no new frame during silence: seq ${f.json.seq} -> ${silent.json.seq}; extra frame ${JSON.stringify({changed:silent.json.changedWindowRects,backend:silent.json.backend,actionEnd:sent+action.ms,next:extra?.json&&{seq:extra.json.seq,changed:extra.json.changedWindowRects},countRect:f.json.changedWindowRects})}`)}/* The independent capture may repaint the window, so it runs after the silence window. */const shot=await call('screenshot',{target,detail:'full'});const pixelProof=sameCountPixels(f.r,shot.r,node,win,f.json.windowScale);assert.ok((await find(target,{title:`Count ${i+1}`,exact:true})).length);const pipeFrame=frames.find(v=>v.seq===f.json.seq);assert.ok(pipeFrame,'one-digit change appears on pipe before silence');digits.push({sent,actionMs:action.ms,decisionToFreshMs:freshAt-sent,pipeMs:pipeFrame.received-sent,freshReadMs:f.ms,backend:f.json.backend,pixelProof,inputSeq:f.json.inputSeq,confirmedInputSeq:f.json.confirmedInputSeq,replyToFreshSeq:f.json.seq,beforeSeq:f0.json.seq,silentSeq:silent.json.seq})}
 out.cases.inputDigit={verified:5,rows:digits,pipeFrames:frames.length};await call('live_stop',{});socket.destroy();socket=undefined;
 // Arm a provider getter only after the native lease's first key step begins.
 writeFileSync(cue,'Provider wedge test: keep all input untouched');const beforeWebKeys=keyCount(webKeys),beforeWedgeInjected=(await observer.snapshot()).injectedKeys;writeFileSync(arm,'arm');
 const wedgeJob=await start('run_sequence',{target:String(ww.id),steps:[{action:'keys',keys:'shift',takeover:true},{action:'verify',find:{title:'Provider wedge probe',exact:true}},{action:'keys',keys:'a',takeover:true}]});
 const wt=performance.now();let wedgedAt,returnedAt,keysAtWedge,heldAtReturn,replyAt,providerRecoveredAt,blockedAtReturn=false;
 const reply=wedgeJob.reply.then(value=>{replyAt=performance.now();return value});
 const providerBlocked=()=>existsSync(wedgeState)&&readFileSync(wedgeState,'utf8').startsWith('wedged');
 const heldSeen=new Set(),heldAfterReturn=new Set();let wedgeSamples=0;
 while(active.has(wedgeJob.id)||providerBlocked()){
  if(stopped)throw stopped;
  if(providerBlocked()&&!wedgedAt)wedgedAt=performance.now();
  const s=await observer.snapshot();
  if(wedgedAt){wedgeSamples++;for(const k of s.held)(returnedAt?heldAfterReturn:heldSeen).add(k)}
  if(wedgedAt&&performance.now()-wedgedAt>100&&keysAtWedge===undefined)keysAtWedge=s.injectedKeys;
  if(wedgedAt&&String(foregroundRoot(s)?.id)===target&&!returnedAt){returnedAt=performance.now();heldAtReturn=s.held;blockedAtReturn=providerBlocked()}
  if(performance.now()-wt>25000){server.cancel(wedgeJob.id);break}await sleep(10);
 }
 providerRecoveredAt=performance.now();const wedgeReply=await reply;
 assert.ok(wedgedAt,'provider actually entered blocking getter');assert.ok(returnedAt,'foreground returned independently of wedged provider');
 assert.ok(blockedAtReturn,'provider is still blocked when foreground returns');
 assert.ok(returnedAt-wedgedAt<11000,'10-second lease hand-back bound');
 assert.ok(providerRecoveredAt-wedgedAt>=14000,'independent fixture confirms the full 15-second provider block');
 let nativeQueryMs;
 if(process.env.PAOTUI_NATIVE_FOREGROUND_TRACE&&existsSync(process.env.PAOTUI_NATIVE_FOREGROUND_TRACE)){
 const nativeRows=readFileSync(process.env.PAOTUI_NATIVE_FOREGROUND_TRACE,'utf8').trim().split(/\r?\n/).map(v=>JSON.parse(v));
 const keyReceipt=nativeRows.find(v=>v.phase==='keys-sent'&&String(v.target)===String(ww.id));
 const queryReceipt=nativeRows.find(v=>v.phase==='query-enter'&&String(v.target)===String(ww.id)&&keyReceipt&&v.at>=keyReceipt.at);
 const queryReturn=nativeRows.find(v=>v.phase==='query-return'&&queryReceipt&&v.caller===queryReceipt.caller&&String(v.target)===String(ww.id)&&v.at>=queryReceipt.at);
 assert.ok(keyReceipt&&queryReceipt,'native key delivery precedes the blocking query');
 assert.ok(queryReturn&&queryReturn.at-queryReceipt.at>=14000,'native query itself stays blocked for the provider interval');
 nativeQueryMs=queryReturn.at-queryReceipt.at;
 }else assert.ok(replyAt-wt>12000,'without native tracing the original blocked-call bound remains mandatory');
 assert.equal(keysAtWedge,beforeWedgeInjected+1,'initial Shift is inserted before the blocking query');assert.equal(wedgeReply.isError,true);
 await sleep(200);if(process.env.PAOTUI_FIXTURE_EXE){assert.equal(keyCount(webKeys),beforeWebKeys,'no late key into restored fixture');assert.equal(keyCount(wedgeKeys),1,'only the initial Shift reaches the wedged fixture')}
 const wedgeAfter=await observer.snapshot();assert.deepEqual(wedgeAfter.held,[]);assert.deepEqual([...heldSeen],[]);assert.deepEqual(heldAtReturn,[]);assert.deepEqual([...heldAfterReturn],[]);
 assert.equal(wedgeAfter.injectedKeys,keysAtWedge,'no late injected key after the provider wedges');
 out.cases.midLeaseWedge={handBackMs:returnedAt-wedgedAt,callMs:replyAt-wt,providerBlockedMs:providerRecoveredAt-wedgedAt,nativeQueryMs,blockedAtReturn,heldSamples:{n:wedgeSamples,beforeReturn:[...heldSeen],atReturn:heldAtReturn,afterReturn:[...heldAfterReturn]},blockedWorkerConfirmed:true,lateAction:false,keyCounters:{mainBefore:beforeWebKeys,mainAfter:keyCount(webKeys),wedge:keyCount(wedgeKeys),totalAtWedge:keysAtWedge,totalAfter:wedgeAfter.injectedKeys}};
 await phase(target,'canvas');writeFileSync(cue,'Preparing cancellation test');
 const n=ownState()?.placements??120,t=Date.now();const job=await start('gesture',{target,frame:'window',kind:'path',speed:20,start:{x:ox+20,y:oy+200},segments:[{type:'line',x:ox+420,y:oy+200}]});
 await waitState(s=>s?.type==='pointerdown'&&s.at>=t);
 const queued=[await start('gesture',{target,frame:'window',kind:'place',points:[{x:ox+50,y:oy+250}]}),await start('gesture',{target,frame:'window',kind:'place',points:[{x:ox+100,y:oy+250}]})];
 if(unattended){
  // Windows intentionally ignores injected Escape as hardware provenance.
  const before=await observer.snapshot();assert.ok(foregroundRoot(before));await observer.injectEscape(before.foreground,before.pid,before.physical);
  await sleep(100);const injected=await observer.snapshot();assert.equal(injected.physical,before.physical,'injection must not masquerade as hardware');assert.equal(injected.injectedKeys,before.injectedKeys+1,'independent hook observed one injected Escape keydown');
  for(const j of [job,...queued])server.cancel(j.id);
  const replies=await Promise.all([job.reply,...queued.map(j=>j.reply)]);
  assert.ok(replies.every(r=>r.isError),'cancel active and queued calls');await sleep(500);
  assert.ok(replies.every(r=>!/UserStopped/.test(textOf(r))),'injected Escape must not acquire hardware provenance');
  assert.equal(ownState().placements,n);assert.deepEqual((await observer.snapshot()).held,[]);
  out.injectedEscape={performed:true,physical:false,hardwareStopSupported:false,hostCancelledCalls:3,queuedPlacements:0,heldInputReleased:true};out.status='passed';
 }else{
 expectEscape=true;writeFileSync(cue,'PRESS ESCAPE NOW once on your physical keyboard (within 18 seconds)');
 const timeout=setTimeout(()=>{if(!physicalEscape)stop(Error('physical Escape not observed before bounded timeout'))},18000);
 const replies=await Promise.all([job.reply,...queued.map(j=>j.reply)]);clearTimeout(timeout);assert.ok(physicalEscape,'real non-injected Escape observed');assert.ok(replies.every(r=>r.isError&&/UserStopped/.test(textOf(r))),'physical stop rejects active and queued input');await sleep(500);assert.equal(ownState().placements,n);assert.deepEqual((await observer.snapshot()).held,[]);
 out.physicalEscape={performed:true,nonInjected:true,activeAndQueuedRefused:3,queuedPlacements:0,heldInputReleased:true};out.status='passed';
 }
}catch(error){out.status='stopped';out.error=String(error.message).replace(/Foreground is currently held by[^\n]*/g,'Unrelated foreground title omitted');out.stoppedAt=Date.now();try{out.stopState=await observer.snapshot()}catch{}process.exitCode=1}
finally{armed=false;if(unattended)try{out.foregroundTransitions=await observer.transitions();out.timeline=timeline}catch(error){out.foregroundTransitions={error:error.message}}clearInterval(focusTimer);socket?.destroy();server.close();await observer.close();for(const c of children)try{execFileSync('taskkill.exe',['/T','/F','/PID',String(c.pid)],{stdio:'ignore',windowsHide:true})}catch{}assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir())+path.sep));try{rmSync(dir,{recursive:true,force:true})}catch{}}
const dest=process.argv[process.argv.indexOf('--out')+1];if(dest)writeFileSync(dest,JSON.stringify(out,null,1));console.log(JSON.stringify(out,null,1));
