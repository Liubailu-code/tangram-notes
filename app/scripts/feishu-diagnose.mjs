// Read-only diagnostic. Never prints application credentials, message content or image keys.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { loadFeishuConfig } from '../server/channels/feishu-config.mjs';
import { parseFeishuMessage } from '../server/channels/feishu.mjs';
import * as lark from '@larksuiteoapi/node-sdk';
import { normalizeFeishuResourceError } from '../server/channels/feishu-errors.mjs';

const root=process.env.TANGRAM_ROOT || '/var/lib/tangram';
const config=loadFeishuConfig(join(root,'feishu.json'));
if(!config)throw new Error('飞书尚未配置');
const db=new DatabaseSync(join(root,'tangram.db'),{readOnly:true});
const quiet={debug(){},trace(){},info(){},warn(){},error(){}};
const client=new lark.Client({appId:config.appId,appSecret:config.appSecret,appType:lark.AppType.SelfBuild,domain:lark.Domain.Feishu,logger:quiet});
const rows=db.prepare("SELECT message_id,envelope,status,attempts FROM feishu_messages WHERE app_id=? AND status='failed' ORDER BY created_at DESC LIMIT 5").all(config.appId);
console.log(JSON.stringify({failedMessages:rows.length,counts:db.prepare('SELECT status,count(*) count FROM feishu_messages WHERE app_id=? GROUP BY status').all(config.appId)}));
for(const row of rows) {
  const parsed=parseFeishuMessage(JSON.parse(row.envelope));
  if(!parsed.images.length)continue;
  try {
    const result=await client.im.messageResource.get({path:{message_id:row.message_id,file_key:parsed.images[0]},params:{type:'image'}});
    const stream=result.getReadableStream();let bytes=0;
    for await(const chunk of stream){bytes+=chunk.length;if(bytes>10*1024*1024){stream.destroy();break;}}
    console.log(JSON.stringify({download:'ok',bytes,attempts:row.attempts}));
  } catch(error) {
    const normalized=await normalizeFeishuResourceError(error);
    console.log(JSON.stringify({download:'failed',kind:normalized.info.kind,httpStatus:normalized.info.httpStatus,apiCode:normalized.info.apiCode}));
  }
  break;
}
db.close();
