import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export async function inputObserver(){
 const child=spawn(process.env.PAOTUI_FIXTURE_EXE??'powershell.exe',process.env.PAOTUI_FIXTURE_EXE?['--observer']:['-NoProfile','-NonInteractive','-File',path.join(path.dirname(fileURLToPath(import.meta.url)),'fixtures/input-observer.ps1')],{stdio:['pipe','pipe','pipe'],windowsHide:true});
 let buffer='',error='',readyResolve,readyReject;
 const pending=[];
 const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject});
 const listeners=new Set();
 child.stderr.on('data',b=>{error+=b});
 child.stdout.on('data',b=>{buffer+=b;let at;while((at=buffer.indexOf('\n'))>=0){const row=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);if(row.type==='ready')readyResolve();else if(row.type==='state'){pending.shift()?.resolve(row)}else for(const f of listeners)f(row)}});
 child.on('exit',()=>{readyReject(Error(error||'input observer closed'));for(const p of pending)p.reject(Error(error||'input observer closed'));pending.length=0});
 await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(Error('observer startup timeout')),5000).unref())]);
 return{
  snapshot(){return new Promise((resolve,reject)=>{pending.push({resolve,reject});child.stdin.write('state\n')})},
  injectEscape(hwnd,pid,physical){assert.match(String(hwnd),/^\d+$/);assert.ok(Number.isSafeInteger(pid)&&pid>0);assert.ok(Number.isSafeInteger(physical)&&physical>=0);return new Promise((resolve,reject)=>{pending.push({resolve,reject});child.stdin.write(`escape ${hwnd} ${pid} ${physical}\n`)})},
  onPhysical(f){listeners.add(f);return()=>listeners.delete(f)},
  async close(){if(child.exitCode!==null||child.signalCode!==null)return;child.stdin.end('close\n');await new Promise(resolve=>{child.once('exit',resolve);setTimeout(()=>{child.kill();resolve()},2000).unref()})},
 };
}
