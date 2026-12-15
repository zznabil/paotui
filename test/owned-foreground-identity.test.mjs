import test from 'node:test';import assert from 'node:assert/strict';
import {ownedRoot} from './owned-foreground-identity.mjs';
test('owned WebView focus requires its exact owner and live API process identity',()=>{
 const pin={id:'10',pid:20},manifest={id:'10',pid:20,webview:[{pid:30,started:'123'}]};
 const child={foreground:'11',pid:30,root:'10',rootPid:20,started:'123'};
 const read=(s,m=manifest)=>ownedRoot(s,[pin],[m]);
 assert.equal(read({foreground:'10',pid:20}),pin);
 assert.equal(read(child),pin);
 for(const changed of [{pid:31},{root:'12'},{rootPid:21},{started:'124'},{started:''}])assert.equal(read({...child,...changed}),undefined);
 assert.equal(read(child,{...manifest,pid:21}),undefined);
 assert.equal(read({...child,image:'msedgewebview2'},{...manifest,webview:[]}),undefined);
 assert.equal(ownedRoot(child,[],[manifest]),undefined);
});
