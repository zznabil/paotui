// A supported isolated Windows session; no input reaches a host application.
import {spawn} from 'node:child_process';
import {readFileSync,existsSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {sandboxComplete} from './sandbox-progress.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Sandbox connect can pass its pipe handles to a long-lived GUI. Bound the command,
// not the lifetime of those descendants, and always close our own pipe handles.
const command=(file,args,timeout=30000)=>new Promise((resolve,reject)=>{
 const child=spawn(file,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='',done=false;
 const finish=(error)=>{if(done)return;done=true;clearTimeout(timer);child.stdout.destroy();child.stderr.destroy();error?reject(error):resolve(stdout)};
 child.stdout.on('data',b=>{stdout+=b;if(stdout.length>1024*1024){child.kill();finish(Error('Sandbox command output exceeded bound'))}});
 child.stderr.on('data',b=>{stderr=(stderr+b).slice(-4000)});
 child.once('error',finish);child.once('exit',code=>finish(code===0?undefined:Error((stderr+'\n'+stdout).trim()||`Sandbox command failed (${code})`)));
 const timer=setTimeout(()=>{child.kill();finish(Error(`Sandbox command timed out after ${timeout} ms`))},timeout);
});
let id,stage,out={when:new Date().toISOString(),hardwareEvidence:false,status:'stopped'};
try{
 const staged=await command(process.execPath,['test/stage-unattended-sandbox.mjs'],120000);
 const config=staged.trim().split(/\r?\n/).at(-1);assert.ok(config.endsWith('acceptance.wsb'));
 stage=path.dirname(config);out.stage=stage;
 id=randomUUID();out.sandboxId=id;
 await command('wsb.exe',['start','--id',id,'--config',readFileSync(config,'utf8'),'--raw'],120000);
 await command('wsb.exe',['connect','--id',id,'--raw']);
 const results=path.join(stage,'results'),ready=path.join(results,'bootstrap.txt'),deadline=performance.now()+120000;
 while(!existsSync(ready)&&performance.now()<deadline){if(existsSync(path.join(results,'error.txt')))throw Error(readFileSync(path.join(results,'error.txt'),'utf8'));await sleep(250)}
 if(!existsSync(ready)){
  // A probe in the existing interactive login fails if Sandbox never logged on.
  await command('wsb.exe',['exec','--id',id,'--run-as','ExistingLogin','--command','cmd.exe /c echo ready > C:\\results\\cli-probe.txt','--raw']);
  throw Error('Sandbox logon command did not start; preserve guest evidence and stop');
 }
 const until=performance.now()+20*60*1000;
 const driverDeadline=performance.now()+10000;
 while(!sandboxComplete(results,performance.now(),driverDeadline,until)){
  await sleep(500);
 }
 out.status='passed';
}catch(error){out.error=error.message;process.exitCode=1;}
finally{
 if(id)try{await command('wsb.exe',['stop','--id',id,'--raw']);out.cleaned=true}catch(error){out.cleanupError=error.message;process.exitCode=1}
 if(stage)writeFileSync(path.join(stage,'receipt.json'),JSON.stringify(out,null,2));
 console.log(JSON.stringify(out,null,2));
}
