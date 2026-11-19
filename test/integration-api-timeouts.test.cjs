'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../integration.js'),'utf8'),marker='  const classification=';
assert.equal(source.split(marker).length,2,'The API prelude boundary must remain unique.');
function harness(){
 const timers=new Map(),calls=[],redirects=[];let clock=0,nextTimer=0;
 const context={document:{querySelector(){throw Error('No DOM action belongs to this API test');}},location:{search:'?crmClientId=crm-local&crmEventId=19',hash:'',assign(value){redirects.push(value);}},URLSearchParams,AbortController,
  setTimeout(callback,delay){const id=++nextTimer;timers.set(id,{at:clock+delay,callback});return id;},clearTimeout(id){timers.delete(id);},
  fetch(url,options){let resolve,reject;const pending=new Promise((yes,no)=>{resolve=yes;reject=no;});options.signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'})),{once:true});calls.push({url,options,resolve});return pending;}};
 vm.runInNewContext(source.slice(0,source.indexOf(marker))+"globalThis.testApi={api,requests,state};})();",context,{filename:'integration.js'});
 context.testApi.state.session={csrfToken:'synthetic-csrf'};
 return{...context.testApi,calls,timers,redirects,
  advance(milliseconds){const until=clock+milliseconds;while(true){const due=[...timers].filter(([,t])=>t.at<=until).sort((a,b)=>a[1].at-b[1].at)[0];if(!due)break;clock=due[1].at;timers.delete(due[0]);due[1].callback();}clock=until;},
  respond(index,payload={ok:true},status=200){calls[index].resolve(Response.json(payload,{status}));}};
}
test('a CRM context read may remain pending for 50 seconds and then resolve with its original authentication options',async()=>{
 const h=harness(),route='/api/data-sync/crm-context?crmClientId=crm-local&crmEventId=19',pending=h.api(route);
 h.advance(50000);assert.equal(h.calls[0].options.signal.aborted,false);assert.equal(h.requests.size,1);assert.equal(h.calls[0].url,route);
 assert.equal(h.calls[0].options.credentials,'same-origin');assert.equal(h.calls[0].options.cache,'no-store');assert.equal(h.calls[0].options.redirect,'error');
 h.respond(0,{companyId:3,eventId:19,projectId:1651});assert.deepEqual(await pending,{companyId:3,eventId:19,projectId:1651});assert.equal(h.requests.size,0);assert.equal(h.timers.size,0);
});
test('CRM context still aborts at the bounded 180-second preparation deadline and clears its request and timer',async()=>{
 const h=harness(),pending=h.api('/api/data-sync/crm-context'),denied=assert.rejects(pending,/Persiapan aplikasi kantor belum selesai/);
 h.advance(179999);assert.equal(h.calls[0].options.signal.aborted,false);h.advance(1);assert.equal(h.calls[0].options.signal.aborted,true);await denied;assert.equal(h.requests.size,0);assert.equal(h.timers.size,0);
});
test('existing project and options cold reads retain their preparation window',async()=>{
 for(const route of['/api/data-sync/projects','/api/data-sync/options?projectId=1651']){const h=harness(),pending=h.api(route);h.advance(50000);assert.equal(h.calls[0].options.signal.aborted,false,route);h.respond(0);await pending;assert.equal(h.timers.size,0);}
});
test('auth, unrelated, non-GET and lookalike context requests retain their 30-second limit',async()=>{
 for(const[route,method]of[['/api/session','GET'],['/api/auth/logout','POST'],['/api/data-sync/crm-context','POST'],['/api/data-sync/crm-context-extra?x=1','GET'],['/api/data-sync/crm-context/extra','GET'],['/api/data-sync/not-crm-context','GET']]){
  const h=harness(),pending=h.api(route,{method,body:method==='POST'?{}:undefined}),denied=assert.rejects(pending,/Permintaan memerlukan waktu lebih lama/);h.advance(29999);assert.equal(h.calls[0].options.signal.aborted,false,route);h.advance(1);await denied;assert.equal(h.calls[0].options.signal.aborted,true,route);assert.equal(h.requests.size,0);assert.equal(h.timers.size,0);if(method==='POST')assert.equal(h.calls[0].options.headers['X-CSRF-Token'],'synthetic-csrf');
 }
});
test('sync previews and classification actions keep their existing separate deadlines',async()=>{
 for(const[route,deadline,copy]of[['/api/data-sync/preview',90000,/Pemeriksaan memerlukan waktu lebih lama/],['/api/data-sync/classification/preview',180000,/Status penentuan jenis data belum terkonfirmasi/],['/api/data-sync/classification/apply',180000,/Status penentuan jenis data belum terkonfirmasi/]]){const h=harness(),pending=h.api(route,{method:'POST',body:{}}),denied=assert.rejects(pending,copy);h.advance(deadline-1);assert.equal(h.calls[0].options.signal.aborted,false,route);h.advance(1);await denied;assert.equal(h.requests.size,0);assert.equal(h.timers.size,0);}
});
test('an unauthenticated cold context response still returns to central login with the original CRM handoff',async()=>{
 const h=harness(),pending=h.api('/api/data-sync/crm-context?crmClientId=crm-local&crmEventId=19'),denied=assert.rejects(pending,error=>error.status===401);h.advance(50000);h.respond(0,{error:{message:'Central login required'}},401);await denied;assert.deepEqual(h.redirects,['/login?returnTo='+encodeURIComponent('/integrations?crmClientId=crm-local&crmEventId=19')]);assert.equal(h.timers.size,0);assert.equal(h.requests.size,0);
});
