import test,{before} from 'node:test';
import assert from 'node:assert/strict';
import {inputObserver} from './input-observer.mjs';
import {observerFixture} from './observer-fixture.mjs';
let fixture;
before(t=>{if(process.platform==='win32')fixture=observerFixture(t)});
async function refusal(){
 const observer=await inputObserver();
 try{
  const state=await observer.snapshot();
  assert.ok(Number.isSafeInteger(state.physical));
  assert.ok(Number.isSafeInteger(state.injectedKeys)&&state.injectedKeys>=0);
  const transitions=await observer.transitions();
  assert.equal(transitions.type,'transitions');assert.ok(Array.isArray(transitions.rows)&&Number.isSafeInteger(transitions.count));
  assert.ok(Math.abs(transitions.now-Date.now())<5000,'transition clock is epoch milliseconds');
  // HWND zero can never be the owned foreground window. This must send no input.
  await assert.rejects(observer.injectEscape('0',process.pid,state.physical),/identity\/activity refusal/);
 }finally{await observer.close()}
}
async function mode(exe,assembly,use){
 const oldExe=process.env.PAOTUI_FIXTURE_EXE,oldAssembly=process.env.PAOTUI_OBSERVER_ASSEMBLY;
 try{if(exe)process.env.PAOTUI_FIXTURE_EXE=exe;else delete process.env.PAOTUI_FIXTURE_EXE;if(assembly)process.env.PAOTUI_OBSERVER_ASSEMBLY=assembly;else delete process.env.PAOTUI_OBSERVER_ASSEMBLY;await use()}
 finally{if(oldExe===undefined)delete process.env.PAOTUI_FIXTURE_EXE;else process.env.PAOTUI_FIXTURE_EXE=oldExe;if(oldAssembly===undefined)delete process.env.PAOTUI_OBSERVER_ASSEMBLY;else process.env.PAOTUI_OBSERVER_ASSEMBLY=oldAssembly}
}
test('PowerShell observer refuses mismatched identity and closes after refusal',{skip:process.platform!=='win32',timeout:10000},()=>mode(undefined,process.env.PAOTUI_OBSERVER_UNCACHED==='1'?undefined:fixture.dll,refusal));
test('compiled observer refuses mismatched identity and closes after refusal',{skip:process.platform!=='win32',timeout:10000},()=>mode(fixture.exe,undefined,refusal));
test('observer startup timeout terminates its helper instead of keeping the test process alive',{skip:process.platform!=='win32',timeout:10000},async()=>{
 let child;
 await assert.rejects(inputObserver({startupTimeoutMs:1,onSpawn:created=>{child=created}}),/observer startup timeout/);
 assert.ok(child);
 assert.ok(child.exitCode!==null||child.signalCode!==null,'owned helper has terminated before rejection returns');
});
