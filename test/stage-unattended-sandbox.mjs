// Stage only tracked Paotui files and explicit runtime binaries; never map a home/profile.
import {execFileSync} from 'node:child_process';
import {mkdirSync,copyFileSync,cpSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const root=process.cwd(),stage=path.join(root,'scratch',`turn5-sandbox-${process.pid}`);
assert.ok(!existsSync(stage),'Use a new owned staging directory; preserve prior evidence');
const input=path.join(stage,'input'),repo=path.join(input,'repo'),results=path.join(stage,'results');
mkdirSync(repo,{recursive:true});mkdirSync(results);
for(const file of execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean)){
 const dest=path.join(repo,file);mkdirSync(path.dirname(dest),{recursive:true});copyFileSync(path.join(root,file),dest);
}
for(const file of ['test/stage-unattended-sandbox.mjs','test/run-unattended-validation.mjs'])if(existsSync(path.join(root,file)))copyFileSync(path.join(root,file),path.join(repo,file));
copyFileSync(process.execPath,path.join(input,'node.exe'));
mkdirSync(path.join(repo,'.native-build'));
for(const file of ['turn4-final.node','claude-turn3-stamped.node'])copyFileSync(file==='turn4-final.node'&&process.env.PAOTUI_ACCEPTANCE_NATIVE?path.resolve(process.env.PAOTUI_ACCEPTANCE_NATIVE):path.join(root,'.native-build',file),path.join(repo,'.native-build',file));
writeFileSync(path.join(stage,'provenance.json'),JSON.stringify({sourceHead:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),candidateSha256:createHash('sha256').update(readFileSync(path.join(repo,'.native-build','turn4-final.node'))).digest('hex'),networking:'disabled',hostProfilesMapped:false},null,2));
// Dependency installation is confined to this disposable stage; no addon downloads or scripts.
execFileSync('npm.cmd',['install','--omit=dev','--omit=optional','--ignore-scripts','--no-package-lock','--no-audit','--no-fund'],{cwd:repo,stdio:'inherit',shell:true});
const sdk=path.join(process.env.USERPROFILE,'.nuget','packages','microsoft.web.webview2');
cpSync(sdk,path.join(input,'nuget','microsoft.web.webview2'),{recursive:true});
const runtimeRoot=path.join(process.env['ProgramFiles(x86)'],'Microsoft','EdgeWebView','Application');
const runtime=readdirSync(runtimeRoot).map(v=>path.join(runtimeRoot,v)).filter(v=>existsSync(path.join(v,'msedgewebview2.exe'))).at(-1);
assert.ok(existsSync(path.join(runtime,'msedgewebview2.exe')),'WebView2 runtime unavailable');
writeFileSync(path.join(input,'run.ps1'),`$ErrorActionPreference='Stop'
try {
 'guest logon command entered' | Set-Content C:\\results\\started.txt
 Copy-Item -LiteralPath C:\\input\\repo -Destination C:\\paotui -Recurse
 Set-Location C:\\paotui
 $env:PATH='C:\\input;'+$env:PATH
 $env:NUGET_PACKAGES='C:\\input\\nuget'
 $env:WEBVIEW2_BROWSER_EXECUTABLE_FOLDER='C:\\webview-runtime'
 $env:PAOTUI_NATIVE_FILE='C:\\paotui\\test\\bench-native.cjs'
 $env:PAOTUI_STOP_ON_REFUSAL='1'
 foreach($profile in @('baseline','candidate')) {
  $env:PAOTUI_BENCH_NATIVE=if($profile -eq 'baseline'){'C:\\paotui\\.native-build\\claude-turn3-stamped.node'}else{'C:\\paotui\\.native-build\\turn4-final.node'}
  & C:\\input\\node.exe test/bench-speed.mjs --flow fast --unattended true --reps 5 --out "C:\\results\\$profile-families.json" *> "C:\\results\\$profile-families.log"
  if($LASTEXITCODE -ne 0){throw "$profile families stopped; no retry"}
 }
 & C:\\input\\node.exe test/bench-owned-primitives.mjs --unattended --out C:\\results\\primitives.json *> C:\\results\\primitives.log
 if($LASTEXITCODE -ne 0){throw 'primitives stopped'}
 'passed' | Set-Content C:\\results\\complete.txt
} catch { $_ | Out-String | Set-Content C:\\results\\error.txt }
`);
const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const mapping=(host,guest,readOnly)=>`<MappedFolder><HostFolder>${xml(host)}</HostFolder><SandboxFolder>${guest}</SandboxFolder><ReadOnly>${readOnly}</ReadOnly></MappedFolder>`;
writeFileSync(path.join(input,'run.cmd'),'@echo off\r\necho logon command entered > C:\\results\\bootstrap.txt\r\npowershell.exe -NoProfile -File C:\\input\\run.ps1 > C:\\results\\bootstrap.log 2>&1\r\n');
writeFileSync(path.join(stage,'acceptance.wsb'),`<Configuration><VGpu>Disable</VGpu><Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><MappedFolders>${mapping(input,'C:\\input',true)}${mapping(runtime,'C:\\webview-runtime',true)}${mapping(results,'C:\\results',false)}</MappedFolders><LogonCommand><Command>cmd.exe /c C:\\input\\run.cmd</Command></LogonCommand></Configuration>`);
console.log(path.join(stage,'acceptance.wsb'));
