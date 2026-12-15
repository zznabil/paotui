import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {sandboxComplete} from './sandbox-progress.mjs';
test('Sandbox startup bounds preserve policy refusal and require genuine startup receipts',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'paotui-sandbox-gates-'));
 const write=(name,value='')=>writeFileSync(path.join(dir,name),value);
 try{
  assert.equal(sandboxComplete(dir,0,10,100),false);
  write('bootstrap.log','running scripts is disabled');
  assert.throws(()=>sandboxComplete(dir,11,10,100),/policy remains unchanged: running scripts is disabled/);
  write('complete.txt');assert.throws(()=>sandboxComplete(dir,0,10,100),/lacks a driver startup receipt/);
  write('started.txt');assert.equal(sandboxComplete(dir,1,10,100),true);
  write('error.txt','refused');assert.throws(()=>sandboxComplete(dir,1,10,100),/refused/);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
