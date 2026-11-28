import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { openDatabase,Store,replayCheck } from '../server/store.mjs';
import { AssetStore } from '../server/assets.mjs';
import { createApp } from '../server/api.mjs';
import { FeishuBridge } from '../server/channels/feishu.mjs';
import { NoteProcessor } from '../server/processing.mjs';
import { SourceError } from '../server/sources/video.mjs';
mkdirSync('.tmp',{recursive:true});const root=mkdtempSync(resolve('.tmp/feishu-processing-'));
const db=openDatabase(join(root,'tangram.db')),store=new Store({db}),assets=new AssetStore(root),api=createApp({db,store,assets,rootDir:root});
let serial=0,count=0;const sent=[];
const gateway={resolve:()=>({id:'fake',model:'fake',vision:true}),redact:s=>s,async run(r){await r.beforeRequest?.();return {data:r.schema.required.includes('overview')?{overview:'概要包括用户补充的知识。'}:{title:'收集内容',markdown:'材料整理结果'},model:'fake'};}};
const processor=new NoteProcessor({db,store,assets,gateway,rootDir:root,settings:{enabled:true,dailyRequests:50},video:{async prepare(){throw new SourceError('source_access','HTTP 403');}}});
const bridge=new FeishuBridge({db,store,config:{appId:'cli_fixture',allowedOpenIds:['ou_owner']},processor,capture:body=>api['POST /api/capture']({body}),transport:{async send(chat,text){sent.push(text);}},log(){}});
processor.notify=(source,text,key)=>bridge.outbox(key,source.chatId,text);
const send=async text=>{bridge.accept({sender:{sender_type:'user',sender_id:{open_id:'ou_owner'}},message:{message_id:'om_'+(++serial),chat_id:'oc_fixture',chat_type:'p2p',message_type:'text',content:JSON.stringify({text})}});await bridge.drain();};
const check=(name,value)=>{assert.ok(value,name);count++;console.log('ok '+name);};
async function drain(){for(let i=0;i<20;i++){const n=db.prepare("SELECT count(*) c FROM processing_tasks WHERE status='queued'").get().c;if(!n)return;await processor.tick();}throw new Error('processing timeout');}
try {
  await send('仅保存：我的原始想法');check('explicit save-only does not enqueue a model job',db.prepare('SELECT count(*) c FROM processing_tasks').get().c===0);
  await send('https://b23.tv/fixture');check('capture, source provenance and processing job commit together',db.prepare('SELECT count(*) c FROM processing_tasks').get().c===1&&db.prepare("SELECT count(*) c FROM note_materials WHERE kind='source'").get().c===2);
  await drain();await bridge.drain();check('blocked video gives link-only receipt',sent.at(-1).includes('访问链接已保存'));
  await send('最近');await send('打开：1');await send('状态');check('status reports link-only without inventing video content',sent.at(-1).includes('尚无可读取的字幕或音频'));
  await send('补充：B+树的叶节点保存数据，非叶节点保存索引。');check('supplement is linked to open note instead of creating another',db.prepare('SELECT count(*) c FROM nodes').get().c===2&&db.prepare("SELECT count(*) c FROM note_materials WHERE engine='user'").get().c===1);
  await send('整理');await drain();await bridge.drain();check('supplemented video summary reaches the same chat',sent.at(-1).includes('视频概要已生成')&&sent.at(-1).includes('原视频：'));
  await send('原始材料');check('reading raw materials includes retained supplement',sent.at(-1).includes('非叶节点保存索引'));
  check('complete chat-processing flow remains replayable',replayCheck(db).ok);
  console.log(JSON.stringify({passed:count,root}));
}finally{processor.stop();bridge.stop();db.close();}
