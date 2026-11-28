import { DatabaseSync,backup } from 'node:sqlite';
import { mkdirSync,readFileSync,writeFileSync,cpSync,existsSync,lstatSync,statSync } from 'node:fs';
import { join,resolve,relative,isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase,replayCheck } from './store.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
function safeAsset(root,name) {
  const path=resolve(root,name),rel=relative(resolve(root),path);
  if(isAbsolute(rel)||rel.startsWith('..')||lstatSync(path).isSymbolicLink())throw new Error('备份资产路径无效');return path;
}
export async function createBackup(rootDir,outDir) {
  rootDir=resolve(rootDir);outDir=resolve(outDir);
  if(existsSync(outDir))throw new Error('备份目标已存在，不覆盖');
  mkdirSync(outDir,{recursive:true,mode:0o700});
  const source=new DatabaseSync(join(rootDir,'tangram.db'),{readOnly:true});
  try{await backup(source,join(outDir,'tangram.db'));}finally{source.close();}
  // Upgrade the snapshot only; older local databases remain untouched during backup.
  const db=openDatabase(join(outDir,'tangram.db'));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const assets=db.prepare('SELECT hash,bytes FROM assets').all(),manifest=[];
  try {
    const result=db.prepare('PRAGMA integrity_check').get();if(Object.values(result)[0]!=='ok')throw new Error('数据库完整性检查失败');
    for(const asset of assets) {
      const directory=join('assets',asset.hash.slice(0,2),asset.hash.slice(2,4));
      // Content-addressed paths are independent of device; obtain the extension from the source directory.
      const {readdirSync}=await import('node:fs');
      const file=readdirSync(join(rootDir,directory)).find(name=>name.startsWith(asset.hash+'.'));
      if(!file)throw new Error('有原始资产缺失，备份未完成');
      const name=join(directory,file),path=safeAsset(rootDir,name),data=readFileSync(path);
      if(data.length!==asset.bytes||hash(data)!==asset.hash)throw new Error('原始资产校验失败');
      mkdirSync(join(outDir,directory),{recursive:true,mode:0o700});cpSync(path,join(outDir,name));manifest.push({name:name.replace(/\\/g,'/'),hash:asset.hash,bytes:asset.bytes});
    }
    const events=db.prepare('SELECT count(*) count FROM events').get().count;
    writeFileSync(join(outDir,'manifest.json'),JSON.stringify({version:1,createdAt:new Date().toISOString(),databaseHash:hash(readFileSync(join(outDir,'tangram.db'))),events,assets:manifest,credentialsIncluded:false},null,2),{mode:0o600});
    return {outDir,events,assets:manifest.length};
  }finally{db.close();}
}
export async function verifyBackup(directory) {
  const manifest=JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8'));
  if(hash(readFileSync(join(directory,'tangram.db')))!==manifest.databaseHash)throw new Error('备份数据库哈希不符');
  for(const file of manifest.assets){const data=readFileSync(safeAsset(directory,file.name));if(hash(data)!==file.hash||data.length!==file.bytes)throw new Error('备份资产校验失败');}
  const db=new DatabaseSync(join(directory,'tangram.db'),{readOnly:true});
  try{if(Object.values(db.prepare('PRAGMA integrity_check').get())[0]!=='ok')throw new Error('数据库检查失败');if(!replayCheck(db).ok)throw new Error('备份事件重放检查失败');}finally{db.close();}
  return {ok:true,events:manifest.events,assets:manifest.assets.length};
}
export async function restoreBackup(directory,destination) {
  await verifyBackup(directory);
  if(existsSync(destination))throw new Error('恢复目标已存在，不覆盖');
  cpSync(directory,destination,{recursive:true});
  const db=openDatabase(join(destination,'tangram.db'));try{if(!replayCheck(db).ok)throw new Error('恢复后事件检查失败');}finally{db.close();}
  return {destination,ok:true};
}
