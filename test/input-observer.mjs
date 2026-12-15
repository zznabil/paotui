import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export async function inputObserver({startupTimeoutMs=5000,onSpawn}={}){
 assert.ok(Number.isFinite(startupTimeoutMs)&&startupTimeoutMs>0&&startupTimeoutMs<=5000);
 const child=spawn(process.env.PAOTUI_FIXTURE_EXE??'powershell.exe',process.env.PAOTUI_FIXTURE_EXE?['--observer']:['-NoProfile','-NonInteractive','-File',path.join(path.dirname(fileURLToPath(import.meta.url)),'fixtures/input-observer.ps1')],{stdio:['pipe','pipe','pipe'],windowsHide:true});
 let buffer='',error='',readyResolve,readyReject,failure,readyTimer;
 const pending=[],listeners=new Set();
 const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject});
 const closed=new Promise(resolve=>child.once('close',resolve));
 const fail=cause=>{failure??=cause;readyReject(failure);for(const p of pending.splice(0))p.reject(failure)};
 const destroy=()=>{child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();listeners.clear()};
 async function stop(force=false){
  if(child.exitCode!==null||child.signalCode!==null){destroy();return}
  if(force){child.kill();destroy()}else child.stdin.end('close\n');
  let timer;try{await Promise.race([closed,new Promise(resolve=>{timer=setTimeout(()=>{child.kill();destroy();resolve()},force?1000:2000)})])}finally{clearTimeout(timer);destroy()}
 }
 child.stderr.on('data',b=>{error=(error+b).slice(-8000)});
 child.once('error',fail);child.stdin.on('error',fail);
 // 'close' drains the helper's diagnostic pipes; 'exit' can precede their data.
 child.once('close',()=>fail(Error(error.trim()||'input observer closed')));
 child.stdout.on('data',b=>{
  try{
   buffer+=b;if(buffer.length>65536)throw Error('observer response exceeded buffer bound');
   let at;while((at=buffer.indexOf('\n'))>=0){const row=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);
    if(row.type==='ready')readyResolve();else if(row.type==='state'||row.type==='transitions')pending.shift()?.resolve(row);else for(const f of listeners)f(row);
   }
  }catch(cause){fail(cause);void stop(true)}
 });
 try{
  onSpawn?.(child);
  await Promise.race([ready,new Promise((_,reject)=>{readyTimer=setTimeout(()=>reject(Error('observer startup timeout')),startupTimeoutMs)})]);
 }catch(cause){fail(cause);await stop(true);throw cause}finally{clearTimeout(readyTimer)}
 const request=line=>{
  if(failure)return Promise.reject(failure);
  if(pending.length>=64)return Promise.reject(Error('observer request queue exceeded bound'));
  return new Promise((resolve,reject)=>{pending.push({resolve,reject});child.stdin.write(line+'\n')});
 };
 return{
  snapshot(){return request('state')},
  // Foreground transitions Windows reported, newest last (bounded ring).
  transitions(){return request('transitions')},
  injectEscape(hwnd,pid,physical){assert.match(String(hwnd),/^\d+$/);assert.ok(Number.isSafeInteger(pid)&&pid>0);assert.ok(Number.isSafeInteger(physical)&&physical>=0);return request(`escape ${hwnd} ${pid} ${physical}`)},
  onPhysical(f){listeners.add(f);return()=>listeners.delete(f)},
  close(){return stop()},
 };
}
