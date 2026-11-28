import { join } from 'node:path';
import { openDatabase,Store } from '../server/store.mjs';
import { AssetStore } from '../server/assets.mjs';
import { ModelGateway } from '../server/models.mjs';
import { loadProcessingConfig } from '../server/processing-config.mjs';
import { NoteProcessor } from '../server/processing.mjs';
import { createApp } from '../server/api.mjs';
import { createHash } from 'node:crypto';

const root=process.env.TANGRAM_ROOT||'/var/lib/tangram',db=openDatabase(join(root,'tangram.db'));
const gateway=new ModelGateway({configPath:join(root,'gateway.json'),db}),settings=loadProcessingConfig(join(root,'processing.json'));
const processor=new NoteProcessor({db,store:new Store({db}),assets:new AssetStore(root),gateway,rootDir:root,settings,recover:false});
try {
  if(process.argv.includes('--video-url')) {
    const index=process.argv.indexOf('--video-url'),url=process.argv[index+1],titleIndex=process.argv.indexOf('--title'),title=titleIndex>=0?process.argv[titleIndex+1]:'';
    const key=createHash('sha256').update(url).digest('hex');
    const api=createApp({db,store:processor.store,rootDir:root,assets:processor.assets});
    const nodeId=api['POST /api/capture']({body:{saveOnly:true,requestId:'video_sample_'+key,items:[{kind:'text',text:(title?title+'\n':'')+url}]}}).results[0].nodeId;
    const source=db.prepare("SELECT app_id,chat_id,message_id FROM feishu_messages WHERE status='done' ORDER BY created_at DESC LIMIT 1").get();
    console.log(JSON.stringify(processor.enqueue(nodeId,source?{channel:'feishu',appId:source.app_id,chatId:source.chat_id,messageId:source.message_id}:{},{explicit:true,requestKey:'sample_video_'+key})));
  } else if(process.argv.includes('--sample-image')) {
    const row=db.prepare("SELECT m.node_id,m.app_id,m.chat_id,m.message_id FROM feishu_messages m JOIN nodes n ON n.id=m.node_id WHERE m.status='done' AND n.deleted_at IS NULL AND EXISTS(SELECT 1 FROM node_assets a WHERE a.node_id=n.id AND a.deleted_at IS NULL) ORDER BY m.created_at DESC LIMIT 1").get();
    if(!row)throw new Error('没有可用的已保存截图样本');
    console.log(JSON.stringify(processor.enqueue(row.node_id,{channel:'feishu',appId:row.app_id,chatId:row.chat_id,messageId:row.message_id},{explicit:true})));
  } else {
    console.log(JSON.stringify({configured:processor.configured(),automatic:processor.automatic(),limits:{dailyRequests:settings.dailyRequests,maxVideoSeconds:settings.maxVideoSeconds},models:gateway.view().profiles.map(p=>({name:p.name,model:p.model,vision:p.vision,hasKey:p.hasKey})),tasks:db.prepare('SELECT id,status,stage,attempts,error FROM processing_tasks ORDER BY created_at DESC LIMIT 12').all(),materials:db.prepare('SELECT kind,count(*) count FROM note_materials GROUP BY kind').all()}));
  }
}finally{processor.stop();db.close();}
