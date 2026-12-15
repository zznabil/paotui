import test from 'node:test';
import assert from 'node:assert/strict';
import {inputObserver} from './input-observer.mjs';
test('owned input observer refuses mismatched Escape identity and closes after helper refusal',{skip:process.platform!=='win32',timeout:10000},async()=>{
 const observer=await inputObserver();
 try{
  const state=await observer.snapshot();
  assert.ok(Number.isSafeInteger(state.physical));
  assert.ok(Number.isSafeInteger(state.injectedKeys)&&state.injectedKeys>=0);
  // HWND zero can never be the owned foreground window. This must send no input.
  await assert.rejects(observer.injectEscape('0',process.pid,state.physical),/identity\/activity refusal/);
 }finally{await observer.close()}
});
