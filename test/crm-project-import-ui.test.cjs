'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const html = read('crm-project-import.html');
const script = read('crm-project-import.js');
const origin = 'https://crm.example.test', prefix = 'tagtog.crm-project-import.';
const project = id => ({id, name:'Proyek ' + id, addOn:'Tele'});
const list = (...ids) => ({batchToken:'one-run', csrfToken:'csrf', companyId:7, projects:ids.map(project), invalidCount:0});
const ok = (id, action) => ({action, projectId:id, eventId:id+80, companyId:7, destination:'AUTO'});
const error = status => Response.json({error:{message:'server'}}, {status});

function open(replies, standalone = false) {
  const calls = [], messages = [], elements = new Map();
  const element = () => ({children:[],textContent:'',dataset:{},append(...items){this.children.push(...items);}});
  for (const match of html.matchAll(/<[^>]+\bid="([\w-]+)"[^>]*>/g))
    elements.set(match[1], {...element(), hidden:/\bhidden\b/.test(match[0])});
  const el = id => {assert.ok(elements.has(id));return elements.get(id);};
  let listener, done;
  const complete = new Promise(resolve => {done=resolve;});
  const window = {addEventListener(name, fn){assert.equal(name,'message');listener=fn;}};
  window.parent = standalone ? window : {postMessage(message,target){
    messages.push({...message,target});
    if (message.type===prefix+'batch-completed') done();
  }};
  vm.runInNewContext(script, {
    location:{search:'?crmClientId=crm-local'}, URLSearchParams, AbortSignal, window,
    document:{getElementById:el, createElement:element, querySelector:()=>({content:origin})},
    async fetch(route,init){
      calls.push({route,method:init.method||'GET',body:init.body&&JSON.parse(init.body),csrf:init.headers['X-CSRF-Token']});
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : Response.json(reply);
    }
  });
  const send = (type, override={})=>listener?.({origin,source:window.parent,data:{type:prefix+type},...override});
  return {el,calls,messages,send,async run(){send('start');await complete;}};
}

test('GET never starts a sync, and only a verified CRM parent can start once per click',async()=>{
  assert.doesNotMatch(html, /<select|Pilih proyek|Konfirmasi impor/);
  const direct = open([],true);
  direct.send('start');
  assert.equal(direct.calls.length,0);
  const ui=open([list(1,2,3),ok(1,'CREATE'),ok(2,'UPDATE'),ok(3,'EXISTING')]);
  ui.send('start',{origin:'https://other.example.test'});
  ui.send('start',{source:{}});
  ui.send('hello');
  assert.equal(ui.calls.length,0);
  assert.equal(ui.messages.filter(m=>m.type===prefix+'ready').length,2);
  ui.send('start');
  await ui.run();
  ui.send('start');
  assert.equal(ui.calls.length,4);
  assert.equal(ui.calls[0].route,'/api/project-import/projects?crmClientId=crm-local');
  for(const projectId of [1,2,3]) assert.deepEqual(ui.calls[projectId],
    {route:'/api/project-import/sync',method:'POST',body:{batchToken:'one-run',projectId},csrf:'csrf'});
  for(const id of ['created','updated','existing']) assert.equal(ui.el(id).textContent,'1');
  assert.equal(ui.el('review').hidden,true);
  assert.equal(ui.el('next').hidden,false);
  assert.ok(ui.messages.every(m=>m.target===origin));
  assert.equal(ui.messages.filter(m=>m.type===prefix+'batch-completed').length,1);
  assert.equal(ui.messages.at(-2).busy,false);
});

test('all 47 rows are reviewed even when three are ambiguous and many map to the same event', async()=>{
  const rows = Array.from({length:47},(_,i)=>i+1);
  const ui = open([list(...rows),...rows.map(id=>[3,14,42].includes(id)?error(409):{...ok(id,'EXISTING'),eventId:81})]);
  await ui.run();
  assert.equal(ui.calls.length,48);
  assert.equal(ui.el('existing').textContent,'44');
  assert.equal(ui.el('issues').textContent,'3');
  assert.equal(ui.el('errors').children.length,3);
  assert.equal(ui.el('review').open,true);
  assert.match(ui.el('notice').textContent,/47 proyek.*1 event berbeda/);
});

test('isolated errors are visible, loss of authorization or uncertain response halts remaining requests',async()=>{
  for (const failure of [error(401),error(403),error(410),error(429),error(502),new Error('offline'),
    {...ok(3,'UPDATE'),companyId:2},ok(45,'UPDATE')]) {
    const ui = open([list(1,2,3,4),ok(1,'CREATE'),error(422),failure,ok(4,'CREATE')]);
    await ui.run();
    assert.equal(ui.calls.length,4);
    assert.equal(ui.el('created').textContent,'1');
    assert.equal(ui.el('issues').textContent,'1');
    assert.equal(ui.el('notice').dataset.kind,'error');
    assert.match(ui.el('notice').textContent,/2 dari 4/);
    assert.equal(ui.messages.at(-1).type,prefix+'batch-completed');
  }
});

test('empty, ineligible and duplicate lists never submit a project',async()=>{
  for(const response of [list(),list(1,1),{...list(1),projects:[{...project(1),addOn:' - '}]},error(403)]) {
    const ui=open([response]);
    await ui.run();
    assert.equal(ui.calls.length,1);
    assert.equal(ui.messages.at(-1).type,prefix+'batch-completed');
    assert.equal(ui.el('progress').hidden,true);
  }
  const incomplete=open([{...list(),invalidCount:2}]);
  await incomplete.run();
  assert.equal(incomplete.el('issues').textContent,'2');
  assert.equal(incomplete.el('next').hidden,true);
});
