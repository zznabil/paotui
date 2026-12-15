import {existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
export function sandboxComplete(results,now,driverDeadline,totalDeadline){
 const file=name=>path.join(results,name);
 if(existsSync(file('error.txt')))throw Error(readFileSync(file('error.txt'),'utf8'));
 const started=existsSync(file('started.txt'));
 if(existsSync(file('complete.txt'))){if(!started)throw Error('Sandbox completion lacks a driver startup receipt');return true}
 if(now>driverDeadline&&!started)
  throw Error(`Sandbox driver did not enter; policy remains unchanged: ${existsSync(file('bootstrap.log'))?readFileSync(file('bootstrap.log'),'utf8').slice(-4000):'no startup receipt'}`);
 if(now>totalDeadline)throw Error('Owned acceptance exceeded its 20-minute bound');
 return false;
}
