import assert from 'node:assert/strict';
import {test} from 'node:test';
import {encodePng} from '../server/blank.mjs';
process.env.PAOTUI_STOP_ON_REFUSAL='1';
process.env.PAOTUI_TAKEOVER='prefer';
const {useNative,callTool,shutdown}=await import('../server/tools.mjs');
let batches=0,legacy=0;
class Session{
 capabilities={backend:'win32',takeover:true};features={takeoverBatch:true};screenState={};escapeStops=0;verificationWarnings=[];
 setRunDeadline(){}cancel(){}async close(){}
 async listWindows(){return[{id:'9',pid:4,title:'Owned target',x:0,y:0,width:400,height:300},{id:'10',pid:5,title:'Owned holder',focused:true,x:500,y:0,width:400,height:300}]}
 async capture(){return{data:encodePng({width:400,height:300,rgba:Buffer.alloc(400*300*4)}),width:400,height:300,coordinateWidth:400,coordinateHeight:300}}
 async takeoverBatch(){batches++;throw Error('InputFailed: Windows refused to activate the exact target window 9; no input was sent')}
 async click(){legacy++;throw Error('legacy route must not run')}
}
useNative({DesktopSession:Session});
test('strict operator profile stops at the first activation refusal without retry or downgrade',async()=>{
 try{await assert.rejects(callTool('gesture',{target:'9',kind:'place',frame:'window',points:[{x:10,y:10}]},{requestId:1}),/refused to activate/);assert.equal(batches,1);assert.equal(legacy,0)}finally{await shutdown(10)}
});
