import test from 'node:test';import assert from 'node:assert/strict';import {safetyStop} from './acceptance-stop.mjs';
test('unattended suite stops on observed native foreground refusal and real activity',()=>{
 for(const message of ['InputFailed: the exact target lost foreground; stopped sending takeover input','ForegroundRequired: the target must already hold foreground; no input or activation was sent','InputFailed: the exact element did not retain keyboard focus; no keys were sent','UserIntervened: target or user admission changed before element focus','User activity; stopped','Windows refused normal fixture startup foreground','Owned launcher admission refused','Cancelled: desktop operation cancelled','UserStopped'])assert.equal(safetyStop(message),true,message);
 assert.equal(safetyStop('ValueUnconfirmed: the write may have landed; re-read before retrying'),false);
 assert.equal(safetyStop(JSON.stringify({syntheticCancellation:{physical:false,heldInputReleased:5}})),false);
});
