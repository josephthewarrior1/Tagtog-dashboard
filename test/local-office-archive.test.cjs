'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Readable,Writable}=require('node:stream');
const {openArchive,privatePath}=require('../ops/local-office/archive.cjs');
const {maintain}=require('../ops/local-office/backup.cjs');

function directory(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tagtog-archive-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('office archive binds both files and metadata to the office and to the snapshot',async t=>{
  const dir=directory(t);
  const a=openArchive(dir,4);
  const first=await a.write(Readable.from(['qa-sensitive',' local only']));
  const second=await a.write(Readable.from(['image']));
  a.seal({records:[first,second]});
  const b=openArchive(dir,4,a.id);
  const decoded=b.load();
  assert.equal(decoded.count,2);
  let value='';
  await b.read(decoded.records[0],new Writable({write(chunk,enc,cb){value+=chunk;cb();}}));
  assert.equal(value,'qa-sensitive local only');
  assert.throws(()=>openArchive(dir,6,a.id).load());
  assert.throws(()=>b.seal({}));
  assert.throws(()=>a.seal({}));
  await assert.rejects(b.read({...first,n:second.n}));
  const other=openArchive(dir,4);
  const another=await other.write(Readable.from(['qa-sensitive',' local only']));
  other.seal({records:[another]});
  await assert.rejects(b.read(another));
  const source=path.join(dir,'snapshots',a.id);
  for (const item of fs.readdirSync(source)) assert(!fs.readFileSync(path.join(source,item)).includes('qa-sensitive'));
  const encrypted=fs.readFileSync(path.join(source,'0.bin'));
  encrypted[0]^=1;
  fs.writeFileSync(path.join(source,'0.bin'),encrypted);
  await assert.rejects(b.read(first));
  fs.truncateSync(path.join(source,'manifest.bin'),4);
  assert.throws(()=>b.load());
});
test('a missing archive key is not silently replaced',async t=>{
  const dir=directory(t);
  const a=openArchive(dir,4);
  fs.renameSync(path.join(dir,'snapshot.key'),path.join(dir,'old.key'));
  assert.throws(()=>openArchive(dir,4));
  assert.throws(()=>openArchive(dir,4,a.id));
  assert(!fs.existsSync(path.join(dir,'snapshot.key')));
});
test('invalid recovery inputs and remote configuration fail before any maintenance or database change',async t=>{
  const dir=directory(t);
  for(const part of ['..','../archive','a/b','f:stream',path.resolve(dir,'other')]) {
    assert.throws(()=>privatePath(dir,part));
  }
  for(const id of [-1,'4',null,4.2,{},0]) await assert.rejects(maintain({},id,'save'));
  for(const id of ['..','A'.repeat(24),'db','a'.repeat(26)]) assert.throws(()=>openArchive(dir,4,id));
  const config={directory:dir,portalOrigin:'https://example.invalid',iamBaseUrl:'http://127.0.0.1:24101'};
  await assert.rejects(maintain(config,4,'save'));
  await assert.rejects(maintain(config,4,'restore'));
  await assert.rejects(maintain(config,4,'restore','../../other'));
  await assert.rejects(maintain(config,4,'delete'));
  assert.deepEqual(fs.readdirSync(dir),[]);
});
