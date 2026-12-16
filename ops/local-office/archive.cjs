'use strict';

// The key is stored outside the snapshot directory. Never include it in a
// hand-off with the archive. Bind every stream to its office, snapshot and slot.
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {pipeline}=require('node:stream/promises');
const {Writable}=require('node:stream');

function requireBackup(condition) {
  if (!condition) throw new Error('Cadangan tidak lengkap, rusak, atau milik kantor lain.');
}

function privatePath(root,name) {
  const file=path.resolve(root,name);
  requireBackup(path.dirname(file)===root && name===path.basename(file) && !name.includes(':'));
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if (info) requireBackup(!info.isSymbolicLink() && fs.realpathSync(file)===file);
  return file;
}

function openArchive(directory,companyId,id) {
  const root=fs.realpathSync(directory);
  const writing=id===undefined;
  if (writing) id=crypto.randomBytes(12).toString('hex');
  requireBackup(Number.isSafeInteger(companyId) && companyId>0 && /^[a-f0-9]{24}$/.test(id));
  const keyfile=privatePath(root,'snapshot.key');
  const vault=privatePath(root,'snapshots');
  if (writing && !fs.existsSync(keyfile)) {
    requireBackup(!fs.existsSync(vault));
    fs.writeFileSync(keyfile,crypto.randomBytes(32),{flag:'wx',mode:0o600});
  }
  const master=fs.readFileSync(keyfile);
  requireBackup(master.length===32);
  const prefix=['tagtog-office-1',companyId,id].join('/');
  const key=purpose=>crypto.createHmac('sha256',master).update(prefix+'/'+purpose).digest();
  if (writing && !fs.existsSync(vault)) fs.mkdirSync(vault,{mode:0o700});
  const folder=privatePath(vault,id);
  if (writing) fs.mkdirSync(folder,{mode:0o700});
  const manifest=privatePath(folder,'manifest.bin');
  const part=n=>{
    requireBackup(Number.isSafeInteger(n) && n>=0);
    return privatePath(folder,n+'.bin');
  };
  let count=0;
  async function write(source) {
    requireBackup(writing && !fs.existsSync(manifest));
    const n=count++;
    const iv=crypto.randomBytes(12);
    const cipher=crypto.createCipheriv('aes-256-gcm',key(n),iv);
    await pipeline(source,cipher,fs.createWriteStream(part(n),{flags:'wx',mode:0o600}));
    return {n,iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex')};
  }
  async function read(entry,destination=new Writable({write(chunk,enc,cb){cb();}})) {
    requireBackup(!writing);
    const {n,iv,tag}=entry;
    requireBackup(/^[a-f0-9]{24}$/.test(iv) && /^[a-f0-9]{32}$/.test(tag));
    const decipher=crypto.createDecipheriv('aes-256-gcm',key(n),Buffer.from(iv,'hex'));
    decipher.setAuthTag(Buffer.from(tag,'hex'));
    await pipeline(fs.createReadStream(part(n)),decipher,destination);
  }
  function seal(data) {
    requireBackup(writing && !fs.existsSync(manifest) && count>0);
    const iv=crypto.randomBytes(12);
    const cipher=crypto.createCipheriv('aes-256-gcm',key('manifest'),iv);
    const content=JSON.stringify({...data,id,companyId,count,createdAt:new Date().toISOString()});
    const encrypted=Buffer.concat([cipher.update(content,'utf8'),cipher.final()]);
    const tmp=privatePath(folder,'manifest.tmp');
    fs.writeFileSync(tmp,Buffer.concat([iv,cipher.getAuthTag(),encrypted]),{flag:'wx',mode:0o600});
    fs.renameSync(tmp,manifest);
  }
  function load() {
    requireBackup(!writing);
    const data=fs.readFileSync(manifest);
    const decipher=crypto.createDecipheriv('aes-256-gcm',key('manifest'),data.subarray(0,12));
    decipher.setAuthTag(data.subarray(12,28));
    const value=JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8'));
    requireBackup(value.id===id && value.companyId===companyId && value.count>0);
    return value;
  }
  return {id,write,read,seal,load};
}
module.exports={openArchive,privatePath,requireBackup};
