// Every case gets a new interactive guest. Failed mutations are never replayed.
import {spawn} from 'node:child_process';import {writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {safetyStop} from './acceptance-stop.mjs';
const dest=path.resolve(process.argv[2]??`scratch/turn5-suite-${process.pid}.json`);
const report={when:new Date().toISOString(),hardwareEvidence:false,modelCalls:0,cases:[]};
const allIsolated=process.argv.includes('--all-isolated');report.allIsolated=allIsolated;
const families=['clock','outline','diagram','slow','queue','draft','parallel'];
const cases=families.flatMap(family=>['baseline','candidate'].map(profile=>({profile,family}))).concat([{profile:'candidate',family:'primitives'}]);
for(const {profile,family} of cases){
 const child=spawn(process.execPath,['test/run-unattended-validation.mjs'],{env:{...process.env,PAOTUI_ACCEPTANCE_PROFILE:profile,PAOTUI_ACCEPTANCE_FAMILY:family},windowsHide:true,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',b=>{stdout+=b});child.stderr.on('data',b=>{stderr=(stderr+b).slice(-8000)});
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)});
 let receipt;try{receipt=JSON.parse(stdout)}catch{receipt={status:'failed',error:stderr||stdout}}
 const row={profile,family,code,receipt,results:{}};
 if(receipt.stage){const provenance=path.join(receipt.stage,'provenance.json');if(existsSync(provenance))row.provenance=JSON.parse(readFileSync(provenance,'utf8'));const directory=path.join(receipt.stage,'results');if(existsSync(directory))for(const f of readdirSync(directory).filter(f=>f.endsWith('.json')))try{row.results[f]=JSON.parse(readFileSync(path.join(directory,f),'utf8'))}catch{}}
 report.cases.push(row);writeFileSync(dest,JSON.stringify(report,null,2));
 console.log(`${profile} ${family}: ${receipt.status}; ${receipt.error??''}`);
 if(/safety stop/i.test(receipt.error??'')||safetyStop(receipt.error??'')){
  const details=JSON.stringify(row.results)+String(receipt.error??'');
  const human=/UserStopped|user activity|physical activity|user (typed|intervened|moved)/i.test(details);
  if(!allIsolated||!receipt.cleaned||human){report.safetyStop=true;break}
  row.contextStopped=true; // The failed guest is destroyed; never retry this case or its inputs.
 }
}
report.status=report.cases.length===cases.length&&report.cases.every(c=>c.code===0)?'passed':'incomplete';
writeFileSync(dest,JSON.stringify(report,null,2));if(report.status!=='passed')process.exitCode=1;
