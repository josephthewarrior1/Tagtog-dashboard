'use strict';

const {constants}=require('node:fs');
const fs=require('node:fs/promises');

async function readPrivateHexKey(keyFile) {
  const invalid=()=>new Error('Invalid internal service key file');
  if (!(await fs.lstat(keyFile)).isFile()) throw invalid();
  const file=await fs.open(keyFile,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
  try {
    const stat=await file.stat();
    if (!stat.isFile()||![64,65,66].includes(stat.size)||(process.platform!=='win32'&&(stat.mode&0o027))) throw invalid();
    const bytes=Buffer.alloc(67);
    const {bytesRead}=await file.read(bytes,0,bytes.length,0);
    const value=bytes.subarray(0,bytesRead).toString('utf8');
    if (bytesRead!==stat.size||!/^[0-9a-f]{64}(?:\r?\n)?$/.test(value)) throw invalid();
    return value.slice(0,64);
  } finally {
    await file.close();
  }
}

module.exports={readPrivateHexKey};
