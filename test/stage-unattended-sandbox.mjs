// Stage only tracked Paotui files and explicit runtime binaries; never map a home/profile.
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,copyFileSync,cpSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const root=process.cwd();mkdirSync(path.join(root,'scratch'),{recursive:true});
const stage=mkdtempSync(path.join(root,'scratch','turn5-sandbox-'));
const selectedProfile=process.env.PAOTUI_ACCEPTANCE_PROFILE,selectedFamily=process.env.PAOTUI_ACCEPTANCE_FAMILY;
assert.ok(!selectedProfile||['baseline','candidate'].includes(selectedProfile),'Unknown profile');
assert.ok(!selectedFamily||['queue','draft','clock','outline','diagram','slow','parallel','primitives','native-tests'].includes(selectedFamily),'Unknown family');
const input=path.join(stage,'input'),repo=path.join(input,'repo'),results=path.join(stage,'results');
mkdirSync(repo,{recursive:true});mkdirSync(results);
for(const file of execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean)){
 const dest=path.join(repo,file);mkdirSync(path.dirname(dest),{recursive:true});copyFileSync(path.join(root,file),dest);
}
for(const file of ['test/stage-unattended-sandbox.mjs','test/run-unattended-validation.mjs','test/sandbox-progress.mjs','test/owned-foreground-identity.mjs','test/acceptance-stop.mjs','test/fixtures/unattended-host.cs'])if(existsSync(path.join(root,file)))copyFileSync(path.join(root,file),path.join(repo,file));
copyFileSync(process.execPath,path.join(input,'node.exe'));
if(selectedFamily==='native-tests')copyFileSync(path.resolve(process.env.PAOTUI_ACCEPTANCE_NATIVE_TEST_EXE),path.join(input,'native-tests.exe'));
mkdirSync(path.join(repo,'.native-build'));
for(const file of ['turn4-final.node','claude-turn3-stamped.node'])copyFileSync(file==='turn4-final.node'&&process.env.PAOTUI_ACCEPTANCE_NATIVE?path.resolve(process.env.PAOTUI_ACCEPTANCE_NATIVE):path.join(root,'.native-build',file),path.join(repo,'.native-build',file));
writeFileSync(path.join(stage,'provenance.json'),JSON.stringify({sourceHead:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),trackedChanges:execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim(),candidateSha256:createHash('sha256').update(readFileSync(path.join(repo,'.native-build','turn4-final.node'))).digest('hex'),baselineSha256:createHash('sha256').update(readFileSync(path.join(repo,'.native-build','claude-turn3-stamped.node'))).digest('hex'),networking:'disabled',hostProfilesMapped:false},null,2));
// Dependency installation is confined to this disposable stage; no addon downloads or scripts.
execFileSync('npm.cmd',['install','--omit=dev','--omit=optional','--ignore-scripts','--no-package-lock','--no-audit','--no-fund'],{cwd:repo,stdio:'inherit',shell:true});
const sdk=path.join(process.env.USERPROFILE,'.nuget','packages','microsoft.web.webview2');
cpSync(sdk,path.join(input,'nuget','microsoft.web.webview2'),{recursive:true});
const sdkVersion=readdirSync(sdk).map(v=>path.join(sdk,v)).find(v=>existsSync(path.join(v,'lib/net462/Microsoft.Web.WebView2.WinForms.dll')));
const bin=path.join(input,'bin');mkdirSync(bin);
const observerSource=/@'\r?\n([\s\S]*?)\r?\n'@/.exec(readFileSync(path.join(repo,'test/fixtures/input-observer.ps1'),'utf8'))?.[1];
assert.ok(observerSource,'The executable observer must use the exact reviewed observer implementation');
writeFileSync(path.join(bin,'observer.cs'),observerSource);
for(const file of ['Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll'])copyFileSync(path.join(sdkVersion,'lib/net462',file),path.join(bin,file));
copyFileSync(path.join(sdkVersion,'runtimes/win-x64/native/WebView2Loader.dll'),path.join(bin,'WebView2Loader.dll'));
execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),['/nologo','/target:winexe','/platform:x64','/main:OwnedFixtureHost',`/out:${path.join(bin,'PaotuiOwnedFixture.exe')}`,'/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:Accessibility.dll',`/reference:${path.join(bin,'Microsoft.Web.WebView2.Core.dll')}`,`/reference:${path.join(bin,'Microsoft.Web.WebView2.WinForms.dll')}`,path.join(bin,'observer.cs'),path.join(repo,'test/fixtures/unattended-host.cs')],{stdio:'inherit'});
const provenance=path.join(stage,'provenance.json'),sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const fixtureSources=['test/bench-speed.mjs','test/bench-owned-primitives.mjs','test/input-observer.mjs','test/fixtures/unattended-host.cs','test/fixtures/input-observer.ps1','test/fixtures/speed.html','test/owned-foreground-identity.mjs','test/acceptance-stop.mjs'];
fixtureSources.push(...execFileSync('git',['ls-files','server'],{encoding:'utf8'}).trim().split(/\r?\n/).filter(Boolean));
writeFileSync(provenance,JSON.stringify({...JSON.parse(readFileSync(provenance,'utf8')),fixtureSha256:sha(path.join(bin,'PaotuiOwnedFixture.exe')),sdk:path.basename(sdkVersion),sourceFiles:Object.fromEntries(fixtureSources.map(file=>[file,sha(path.join(repo,file))]))},null,2));
const runtimeRoot=path.join(process.env['ProgramFiles(x86)'],'Microsoft','EdgeWebView','Application');
const runtime=readdirSync(runtimeRoot).map(v=>path.join(runtimeRoot,v)).filter(v=>existsSync(path.join(v,'msedgewebview2.exe'))).at(-1);
assert.ok(existsSync(path.join(runtime,'msedgewebview2.exe')),'WebView2 runtime unavailable');
const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const mapping=(host,guest,readOnly)=>`<MappedFolder><HostFolder>${xml(host)}</HostFolder><SandboxFolder>${guest}</SandboxFolder><ReadOnly>${readOnly}</ReadOnly></MappedFolder>`;
writeFileSync(path.join(input,'run.mjs'),`import{cpSync,writeFileSync,existsSync,readFileSync}from'node:fs';import{spawnSync}from'node:child_process';import{safetyStop}from'file:///C:/input/repo/test/acceptance-stop.mjs';
try{
 writeFileSync('C:/results/started.txt','Executable guest driver started; script policy unchanged');
 writeFileSync('C:/results/runtime-preflight.json',JSON.stringify({mappedExecutable:existsSync('C:/webview-runtime/msedgewebview2.exe')}));
 cpSync('C:/webview-runtime','C:/runtime',{recursive:true});
 cpSync('C:/input/repo','C:/paotui',{recursive:true});process.chdir('C:/paotui');
 Object.assign(process.env,{PATH:'C:/input;C:/input/bin;'+process.env.PATH,NUGET_PACKAGES:'C:/input/nuget',WEBVIEW2_BROWSER_EXECUTABLE_FOLDER:'C:\\\\runtime',PAOTUI_NATIVE_FILE:'C:/paotui/test/bench-native.cjs',PAOTUI_STOP_ON_REFUSAL:'1',PAOTUI_FIXTURE_EXE:'C:/input/bin/PaotuiOwnedFixture.exe',PAOTUI_ISOLATED_ACCEPTANCE:'1',PAOTUI_ACCEPTANCE_COOPERATIVE:${JSON.stringify(process.env.PAOTUI_ACCEPTANCE_COOPERATIVE??'')},PAOTUI_NATIVE_FOREGROUND_TRACE:'C:/results/native-foreground.jsonl',PAOTUI_ACCEPTANCE_REQUIRE_CURRENT:${JSON.stringify(process.env.PAOTUI_ACCEPTANCE_REQUIRE_CURRENT??'')}});
 const failures=[];
 if(${JSON.stringify(selectedFamily!=='primitives'&&process.env.PAOTUI_ACCEPTANCE_DIAGNOSTICS!=='1')})delete process.env.PAOTUI_NATIVE_FOREGROUND_TRACE;
 if(${JSON.stringify(selectedFamily==='native-tests')}){
  const nativeResults=[];
  for(const filter of ['desktop::win32::window::tests::','desktop::control::tests::','desktop::ax::tests::','watchdog_expiry_fences_without_synthetic_or_physical_input','ending_watchdog_before_deadline_keeps_the_token_usable']){
   const result=spawnSync('C:/input/native-tests.exe',[filter,'--test-threads=1'],{encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024});
   nativeResults.push({filter,code:result.status,output:(result.stdout??'')+(result.stderr??'')});
  }
  writeFileSync('C:/results/native-tests.json',JSON.stringify(nativeResults,null,2));
  if(nativeResults.some(v=>v.code!==0))throw Error('selected native tests failed');
  writeFileSync('C:/results/complete.txt','passed');process.exit(0);
 }
 const run=(file,args,name)=>{writeFileSync('C:/results/current.txt',name);const r=spawnSync('C:/input/node.exe',[file,...args],{encoding:'utf8',timeout:600000,maxBuffer:4*1024*1024});writeFileSync('C:/results/'+name+'.log',(r.stdout??'')+(r.stderr??''));if(r.status!==0){failures.push(name);const result='C:/results/'+name+'.json',data=existsSync(result)?readFileSync(result,'utf8'):r.stderr??'';if(safetyStop(data))throw Error(name+' safety stop; no subsequent input');}return r.status===0};
 for(const profile of ${JSON.stringify(selectedFamily==='primitives'?[]:selectedProfile?[selectedProfile]:['baseline','candidate'])}){process.env.PAOTUI_BENCH_NATIVE='C:/paotui/.native-build/'+(profile==='baseline'?'claude-turn3-stamped.node':'turn4-final.node');for(const family of ${JSON.stringify(selectedFamily?[selectedFamily]:['queue','draft','clock','outline','diagram','slow','parallel'])})run('test/bench-speed.mjs',['--flow','fast','--unattended','true','--only',family,'--reps','5','--out','C:/results/'+profile+'-'+family+'.json'],profile+'-'+family)}
 if(${JSON.stringify(!selectedFamily||selectedFamily==='primitives')}){process.env.PAOTUI_BENCH_NATIVE='C:/paotui/.native-build/turn4-final.node';run('test/bench-owned-primitives.mjs',['--unattended','--out','C:/results/primitives.json'],'primitives');}if(failures.length)throw Error('Acceptance cases failed without replay: '+failures.join(', '));writeFileSync('C:/results/complete.txt','passed');
}catch(error){writeFileSync('C:/results/error.txt',error.stack);process.exitCode=1}
`);
writeFileSync(path.join(input,'run.cmd'),'@echo off\r\necho logon command entered > C:\\results\\bootstrap.txt\r\nC:\\input\\node.exe C:\\input\\run.mjs > C:\\results\\bootstrap.log 2>&1\r\nif errorlevel 1 if not exist C:\\results\\error.txt copy /y C:\\results\\bootstrap.log C:\\results\\error.txt >nul\r\n');
writeFileSync(path.join(stage,'acceptance.wsb'),`<Configuration><VGpu>Disable</VGpu><Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><MappedFolders>${mapping(input,'C:\\input',true)}${mapping(runtime,'C:\\webview-runtime',true)}${mapping(results,'C:\\results',false)}</MappedFolders><LogonCommand><Command>C:\\input\\bin\\PaotuiOwnedFixture.exe --launcher</Command></LogonCommand></Configuration>`);
console.log(path.join(stage,'acceptance.wsb'));
