// Only direct fixture windows or an API-identified WebView process under that exact owner.
export function ownedRoot(state,pins,manifests=[]){
 const direct=pins.find(p=>String(p.id)===state.foreground&&p.pid===state.pid);if(direct)return direct;
 const owner=pins.find(p=>String(p.id)===state.root&&p.pid===state.rootPid);
 return owner&&manifests.some(m=>m.pid===owner.pid&&String(m.id)===state.root&&
  m.webview?.some(p=>p.pid===state.pid&&typeof p.started==='string'&&p.started.length>0&&p.started===state.started))?owner:undefined;
}
