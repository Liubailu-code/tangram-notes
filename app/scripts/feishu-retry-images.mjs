// Explicit recovery only. Dry-run by default; never calls Feishu or prints message bodies.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { loadFeishuConfig } from '../server/channels/feishu-config.mjs';
import { parseFeishuMessage } from '../server/channels/feishu.mjs';

const root=process.env.TANGRAM_ROOT||'/var/lib/tangram';
const config=loadFeishuConfig(join(root,'feishu.json'));
if(!config)throw new Error('飞书尚未配置');
const commit=process.argv.includes('--commit');
const db=new DatabaseSync(join(root,'tangram.db'),{readOnly:!commit});
db.exec('PRAGMA busy_timeout=5000');
if(commit)db.exec('BEGIN IMMEDIATE');
try {
  const owner=db.prepare('SELECT open_id FROM feishu_bindings WHERE app_id=?').get(config.appId)?.open_id;
  const allowed=new Set([...config.allowedOpenIds,...(owner?[owner]:[])]);
  const rows=db.prepare("SELECT id,envelope,open_id FROM feishu_messages WHERE app_id=? AND status='failed'").all(config.appId).filter(row=>{
    if(!allowed.has(row.open_id))return false;
    try {return parseFeishuMessage(JSON.parse(row.envelope)).images.length>0;}catch{return false;}
  });
  if(commit) {
    for(const row of rows) {
      db.prepare("UPDATE feishu_messages SET status='queued',attempts=0,error=NULL,run_after=? WHERE id=? AND status='failed'").run(Date.now(),row.id);
      db.prepare("UPDATE feishu_outbox SET status='superseded' WHERE app_id=? AND id LIKE ? AND status='queued'").run(config.appId,row.id+':failed%');
    }
    db.exec('COMMIT');
  }
  console.log(JSON.stringify({mode:commit?'requeued':'dry-run',imageMessages:rows.length}));
}catch(error){if(commit)db.exec('ROLLBACK');throw error;}finally{db.close();}
