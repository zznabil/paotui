// Actual MCP guards on non-activating owned WinForms fixtures. No foreground input.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, textOf } from './client.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const dir=mkdtempSync(path.join(tmpdir(),'paotui-background-guards-'));
const title=`paotui-background-guards-${process.pid}`;
const children=[];
const server=startServer({PAOTUI_AUDIT_WINDOW_ONLY:'1'});
await server.init();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const json=r=>{for(const c of r.content??[])try{return JSON.parse(c.text);}catch{}};
const call=(name,args)=>server.call(name,args);
const out={when:new Date().toISOString(),modelCalls:0,scope:'background AX only; fake Send updates a local counter and never sends a message'};
const state=i=>readFileSync(path.join(dir,`${i}.txt`),'utf8');
const step={action:'press',find:{role:'button',title:'Local action',exact:true}};
try {
 const front=json(await call('list_windows',{})).find(w=>w.focused);
 for(let i=0;i<2;i++)children.push(spawn('powershell.exe',['-NoProfile','-STA','-File',path.join(here,'fixtures/background-form.ps1'),'-Title',title,'-StateFile',path.join(dir,`${i}.txt`)],{stdio:'ignore',windowsHide:true}));
 let wins=[];
 for(let i=0;i<100;i++){
  wins=json(await call('list_windows',{title})).filter(w=>children.some(c=>c.pid===w.pid)&&w.title===title);
  if(wins.length===2&&existsSync(path.join(dir,'1.txt')))break;
  await sleep(100);
 }
 assert.equal(wins.length,2);
 const a=wins.find(w=>w.pid===children[0].pid), b=wins.find(w=>w.pid===children[1].pid);
 assert.notEqual(a.pid,b.pid);
 const target=String(a.id);
 const run=steps=>call('run_sequence',{target,steps});
 const denied=await run([{action:'press',find:{role:'button',title:'Send',exact:true}}]);
 assert.equal(denied.isError,true);assert.match(textOf(denied),/ApprovalRequired/);assert.equal(state(0),'Actions 0 Sends 0');
 const disabled=await run([{action:'press',find:{role:'button',title:'Disabled action',exact:true}}]);
 assert.equal(disabled.isError,true);assert.match(textOf(disabled),/Disabled/);assert.equal(state(0),'Actions 0 Sends 0');
 const ambiguous=await run([{action:'press',find:{role:'button',title:'Duplicate',exact:true}}]);
 assert.equal(ambiguous.isError,true);assert.match(textOf(ambiguous),/Ambiguous/);assert.equal(state(0),'Actions 0 Sends 0');
 const approved=await run([{action:'press',find:{role:'button',title:'Send',exact:true},approved:true,expect:{find:{title:'Actions 0 Sends 1',exact:true}}}]);
 assert.ok(!approved.isError,textOf(approved));assert.equal(state(0),'Actions 0 Sends 1');assert.equal(state(1),'Actions 0 Sends 0');
 const good=await run([{...step,expect:{find:{title:'Actions 1 Sends 1',exact:true}}}]);
 assert.ok(!good.isError,textOf(good));assert.equal(state(0),'Actions 1 Sends 1');assert.equal(state(1),'Actions 0 Sends 0');
 const diverged=await run([{...step,expect:{find:{title:'must not exist',exact:true}},timeoutMs:100},step]);
 assert.equal(diverged.isError,true);assert.match(textOf(diverged),/Postcondition/);assert.equal(state(0),'Actions 2 Sends 1');
 const timings=[];
 for(let trial=0;trial<5;trial++){
  const expected=`Actions ${3+trial} Sends 1`;
  const job=server.start('run_sequence',{target,steps:[step,{action:'wait',ms:1000},step]});
  for(let i=0;i<100&&state(0)!==expected;i++)await sleep(10);
  assert.equal(state(0),expected);
  const t=performance.now();server.cancel(job.id);const cancelled=await job.reply;
  timings.push(performance.now()-t);assert.equal(cancelled.isError,true);
  await sleep(1100);assert.equal(state(0),expected);assert.equal(state(1),'Actions 0 Sends 0');
 }
 const sorted=[...timings].sort((a,b)=>a-b);
 out.cancelReplyMs={n:timings.length,first:timings[0],p50:sorted[2],p95:sorted[4],samples:timings};
 const last=json(await call('list_windows',{})).find(w=>w.focused);
 assert.equal(String(last?.id),String(front?.id));assert.equal(last?.pid,front?.pid);
 Object.assign(out,{approvalDenied:true,disabledDenied:true,ambiguityDenied:true,approvedLocalCounter:true,postconditionVerified:true,divergenceStoppedBeforeNextAction:true,cancelStoppedBeforeNextAction:true,sameTitleDifferentProcess:true,otherFixtureUntouched:true,foregroundUnchanged:true,states:[state(0),state(1)]});
 console.log(JSON.stringify(out,null,1));
 const dest=process.argv[process.argv.indexOf('--out')+1];if(dest)writeFileSync(dest,JSON.stringify(out,null,1));
} finally {
 server.close();
 for(const c of children)try{execFileSync('taskkill.exe',['/T','/F','/PID',String(c.pid)],{stdio:'ignore',windowsHide:true});}catch{}
 try{rmSync(dir,{recursive:true,force:true});}catch{}
}
