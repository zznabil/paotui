// Build the exact observer core once, outside its unchanged five-second ready bound.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
export function observerFixture(t){
 const dir=mkdtempSync(path.join(tmpdir(),'paotui-observer-contract-'));
 t.after(()=>{assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir())+path.sep+'paotui-observer-contract-'));rmSync(dir,{recursive:true,force:true})});
 const source=readFileSync(new URL('./fixtures/input-observer.ps1',import.meta.url),'utf8');
 const core=/@'\r?\n([\s\S]*?)\r?\n'@/.exec(source)?.[1];assert.ok(core);
 const file=path.join(dir,'observer.cs'),dll=path.join(dir,'observer.dll'),exe=path.join(dir,'observer.exe'),main=path.join(dir,'main.cs');writeFileSync(file,core);
 writeFileSync(main,`using System;public static class ObserverContractHost{public static int Main(){try{PaotuiInputObserver.Start();Console.WriteLine("{\\\"type\\\":\\\"ready\\\"}");string line;while((line=Console.ReadLine())!=null){if(line=="close")break;if(line=="transitions"){Console.WriteLine(PaotuiInputObserver.Transitions());continue;}if(line.StartsWith("escape ")){var p=line.Split(' ');PaotuiInputObserver.InjectEscape(long.Parse(p[1]),uint.Parse(p[2]),long.Parse(p[3]));}Console.WriteLine(PaotuiInputObserver.Snapshot());}return 0;}catch(Exception e){Console.Error.WriteLine(e.Message);return 1;}finally{PaotuiInputObserver.Stop();}}}`);
 const csc=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
 execFileSync(csc,['/nologo','/target:library','/platform:x64',`/out:${dll}`,file],{windowsHide:true});
 execFileSync(csc,['/nologo','/target:exe','/platform:x64','/main:ObserverContractHost',`/out:${exe}`,file,main],{windowsHide:true});
 return{dll,exe};
}
