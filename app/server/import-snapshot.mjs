import { DatabaseSync } from 'node:sqlite';
import { cpSync,existsSync,mkdirSync,readFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { verifyBackup } from './backup.mjs';
import { replayCheck } from './store.mjs';
import { project } from './project.mjs';

export async function importSnapshot(db,rootDir,snapshot,{commit=false}={}) {
  await verifyBackup(snapshot);
  const source=new DatabaseSync(join(snapshot,'tangram.db'),{readOnly:true});
  try {
    const events=source.prepare('SELECT * FROM events ORDER BY seq').all(),pending=[];
    for(const event of events) {
      const previous=db.prepare('SELECT kind,target_id,payload FROM events WHERE id=?').get(event.id);
      if(previous){if(previous.kind!==event.kind||previous.target_id!==event.target_id||previous.payload!==event.payload)throw new Error('同一事件 ID 内容冲突，停止迁移');continue;}
      pending.push(event);
    }
    // A disjoint snapshot can safely append: no imported entity may already exist.
    for(const event of pending) {
      if(event.kind==='node.created'&&db.prepare('SELECT 1 FROM nodes WHERE id=?').get(event.target_id))throw new Error('节点 ID 冲突，停止迁移');
    }
    const manifest=JSON.parse(readFileSync(join(snapshot,'manifest.json'),'utf8'));
    if(!commit)return {pendingEvents:pending.length,assets:manifest.assets.length,mode:'dry-run'};
    // Immutable asset copies precede the DB transaction; a rollback leaves harmless unused blobs.
    for(const asset of manifest.assets){const out=join(rootDir,asset.name);if(!existsSync(out)){mkdirSync(dirname(out),{recursive:true});cpSync(join(snapshot,asset.name),out);}}
    db.exec('BEGIN IMMEDIATE');
    try {
      const insert=db.prepare('INSERT INTO events(id,hlc,device_id,actor,kind,target_id,payload,created_at) VALUES(?,?,?,?,?,?,?,?)');
      for(const event of pending){const result=insert.run(event.id,event.hlc,event.device_id,event.actor,event.kind,event.target_id,event.payload,event.created_at);project(db,{...event,seq:Number(result.lastInsertRowid),payload:JSON.parse(event.payload)});}
      if(!replayCheck(db).ok)throw new Error('导入后的事件重放不一致，事务已回滚');
      if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('导入后引用校验失败');
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    return {importedEvents:pending.length,assets:manifest.assets.length,mode:'committed'};
  }finally{source.close();}
}
