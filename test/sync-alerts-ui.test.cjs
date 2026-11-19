'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const test=require('node:test');

const source=fs.readFileSync(path.join(__dirname,'../sync-alerts-ui.js'),'utf8');
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
const item=(projectId=17,changes={})=>({id:'a'.repeat(64),projectId,state:'FAILED',message:'Periksa layanan sebelum mencoba lagi.',changedAt:'2026-11-11T08:00:00.000Z',...changes});
const payload=(companyId=1,userId=11,items=[item()])=>({companyId,userId,available:true,total:items.length,items});
function harness(){
 const nodes=new Map(),windowListeners=new Map(),timers=new Map(),calls=[];let nextTimer=0,htmlWrites=0,reloads=0;
 function element(tag='div'){
  const listeners=new Map();
  const value={tag,hidden:true,disabled:false,textContent:'',children:[],listeners,
   append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
   addEventListener(name,listener){listeners.set(name,listener);}};
  Object.defineProperty(value,'innerHTML',{set(){htmlWrites++;throw Error('Alert rendering must never use HTML insertion');}});
  return value;
 }
 for(const name of ['#sync-alerts','#sync-alert-items','#sync-alert-count','#sync-alert-status','#sync-alert-refresh'])nodes.set(name,element());
 const window={addEventListener(name,listener){windowListeners.set(name,listener);}};
 vm.runInNewContext(source,{window,document:{querySelector:name=>nodes.get(name),createElement:element},AbortController,
  fetch(url,options){const pending=deferred();calls.push({url,options,pending});return pending.promise;},
  setTimeout(callback,delay){const id=++nextTimer;timers.set(id,{callback,delay});return id;},clearTimeout:id=>timers.delete(id),
  location:{reload(){reloads++;}}},{filename:'sync-alerts-ui.js'});
 return{nodes,calls,timers,htmlWrites:()=>htmlWrites,reloads:()=>reloads,
  session(companyId=1,userId=11){window.TagtogSyncAlerts.setSession({available:true,companyId,userId});},
  unavailable(){window.TagtogSyncAlerts.setSession(null);},
  respond(index,value=payload(),status=200){calls[index].pending.resolve(Response.json(value,{status}));},
  respondWith(index,response){calls[index].pending.resolve(response);},
  dispatch(name,event={}){windowListeners.get(name)?.(event);},
  refresh(){nodes.get('#sync-alert-refresh').listeners.get('click')();},
  runTimer(delay){const found=[...timers].find(([,timer])=>timer.delay===delay);assert.ok(found,`Expected ${delay}ms timer`);timers.delete(found[0]);found[1].callback();},
  articles:()=>nodes.get('#sync-alert-items').children,
  async settle(){for(let i=0;i<20;i++)await Promise.resolve();},
 };
}

test('alerts use a same-origin authenticated read and render untrusted messages as plain text',async()=>{
 const h=harness(),malicious='<img src=x onerror="globalThis.compromised=true">';h.session();
 assert.equal(h.calls[0].url,'/api/data-sync/alerts');
 assert.equal(h.calls[0].options.credentials,'same-origin');assert.equal(h.calls[0].options.cache,'no-store');assert.equal(h.calls[0].options.redirect,'error');
 h.respond(0,payload(1,11,[item(17,{message:malicious})]));await h.settle();
 const article=h.articles()[0];assert.equal(article.children[1].textContent,malicious);assert.equal(article.children[2].href,'/integrations#projectId=17');
 assert.equal(h.nodes.get('#sync-alert-count').textContent,'1');assert.equal(h.htmlWrites(),0);assert.equal(h.timers.size,1);
 h.dispatch('pagehide');
});

test('wrong actor or company responses clear previously displayed notices and counts',async()=>{
 for(const foreign of [payload(1,22,[item(99)]),payload(2,11,[item(99)])]){
  const h=harness();h.session();h.respond(0);await h.settle();assert.equal(h.articles().length,1);
  h.refresh();h.respond(1,foreign);await h.settle();
  assert.equal(h.articles().length,0);assert.equal(h.nodes.get('#sync-alert-count').textContent,'');
  assert.match(h.nodes.get('#sync-alert-status').textContent,/belum dapat dimuat/);assert.equal(h.nodes.get('#sync-alerts').hidden,false);
  h.dispatch('pagehide');
 }
});

test('a late fetch from a previous company cannot overwrite the current company notices',async()=>{
 const h=harness();h.session(1,11);const old=h.calls[0].options.signal;
 h.session(2,22);assert.equal(old.aborted,true);h.respond(1,payload(2,22,[item(222)]));await h.settle();
 h.respond(0,payload(1,11,[item(111)]));await h.settle();
 assert.match(h.articles()[0].children[0].textContent,/#222$/);assert.equal(h.articles().length,1);assert.equal(h.timers.size,1);
 h.dispatch('pagehide');
});

test('a late JSON body from a previous actor cannot restore notices after a same-company account switch',async()=>{
 const h=harness(),body=deferred();h.session(1,11);h.respondWith(0,{ok:true,status:200,json:()=>body.promise});await h.settle();
 h.session(1,22);h.respond(1,payload(1,22,[item(222)]));await h.settle();
 body.resolve(payload(1,11,[item(111)]));await h.settle();
 assert.match(h.articles()[0].children[0].textContent,/#222$/);assert.equal(h.timers.size,1);h.dispatch('pagehide');
});

test('HTTP401 and403 clear notices without displaying old private status',async()=>{
 for(const status of [401,403]){
  const h=harness();h.session();h.respond(0);await h.settle();h.refresh();h.respond(1,{error:{message:'PRIVATE upstream text'}},status);await h.settle();
  assert.equal(h.articles().length,0);assert.equal(h.nodes.get('#sync-alert-count').textContent,'');assert.equal(h.nodes.get('#sync-alert-status').textContent,'');
  assert.equal(h.nodes.get('#sync-alerts').hidden,true);h.dispatch('pagehide');
 }
});

test('unreadable responses never preserve the previous list or insert a partial notification list',async()=>{
 for(const invalid of [null,payload(1,11,[item(17),item(18,{projectId:'18'})]),{...payload(),total:0}]){
  const h=harness();h.session();h.respond(0);await h.settle();h.refresh();h.respond(1,invalid);await h.settle();
  assert.equal(h.articles().length,0);assert.equal(h.nodes.get('#sync-alert-count').textContent,'');h.dispatch('pagehide');
 }
});

test('pagehide cancels polling and in-flight work and ignores responses after the page closes',async()=>{
 const h=harness();h.session();assert.equal(h.timers.size,1);h.respond(0);await h.settle();
 assert.deepEqual([...h.timers.values()].map(timer=>timer.delay),[30000]);
 h.runTimer(30000);assert.equal(h.calls.length,2);assert.equal(h.calls[1].options.signal.aborted,false);
 h.dispatch('pagehide');assert.equal(h.calls[1].options.signal.aborted,true);assert.equal(h.articles().length,0);
 // Even an adversarial fetch ignoring abort has only its bounded deadline left, never a poll.
 assert.deepEqual([...h.timers.values()].map(timer=>timer.delay),[15000]);h.runTimer(15000);assert.equal(h.timers.size,0);
 h.respond(1,payload());await h.settle();assert.equal(h.articles().length,0);assert.equal(h.timers.size,0);
 h.refresh();h.session(1,11);assert.equal(h.calls.length,2);h.dispatch('pageshow',{persisted:true});assert.equal(h.reloads(),1);
});

test('clearing a session aborts its pending request and a late successful response cannot reveal notices',async()=>{
 const h=harness();h.session();h.unavailable();assert.equal(h.calls[0].options.signal.aborted,true);
 h.respond(0);await h.settle();assert.equal(h.articles().length,0);assert.equal(h.nodes.get('#sync-alerts').hidden,true);assert.equal(h.timers.size,0);
});
