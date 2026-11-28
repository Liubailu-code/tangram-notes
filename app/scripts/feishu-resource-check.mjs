import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import { openDatabase, Store } from '../server/store.mjs';
import { AssetStore } from '../server/assets.mjs';
import { createApp } from '../server/api.mjs';
import { FeishuBridge, createFeishuTransport } from '../server/channels/feishu.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr9sAAAAASUVORK5CYII=','base64');
let permitted=false,requests=0,notices=[],count=0,bridge,uploads=0,imageSends=0;
const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const path=new URL(req.url,'http://localhost');
  const json=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
  if(path.pathname==='/open-apis/auth/v3/tenant_access_token/internal')return json(200,{code:0,tenant_access_token:'fixture-token',expire:7200});
  if(path.pathname.includes('/resources/')) {
    requests++;assert.equal(path.searchParams.get('type'),'image');
    if(!permitted)return json(400,{code:99991672,msg:'Access denied; sensitive_fixture_must_not_be_persisted',error:{permission_violations:[{type:'action_scope_required',subject:'im:message:readonly'}]}});
    res.writeHead(200,{'content-type':'image/png'});return res.end(png);
  }
  if(path.pathname==='/open-apis/im/v1/images'){uploads++;assert.ok(body.includes('message'));return json(200,{code:0,data:{image_key:'img_uploaded_fixture'}});}
  if(path.pathname==='/open-apis/im/v1/messages'){const payload=JSON.parse(body),content=JSON.parse(payload.content);if(payload.msg_type==='image'){imageSends++;assert.equal(content.image_key,'img_uploaded_fixture');}else notices.push(content.text||content.elements?.find(e=>e.tag==='div')?.text.content);return json(200,{code:0,data:{message_id:'om_fixture_reply'}});}
  json(404,{code:404});
});
await new Promise(resolveReady=>server.listen(0,'127.0.0.1',resolveReady));
const quiet={debug(){},trace(){},info(){},warn(){},error(){}};
const client=new lark.Client({appId:'cli_fixture',appSecret:'synthetic-not-real',domain:`http://127.0.0.1:${server.address().port}`,appType:lark.AppType.SelfBuild,logger:quiet});
const transport=createFeishuTransport(client);
mkdirSync('.tmp',{recursive:true});
const root=mkdtempSync(resolve('.tmp/feishu-resource-check-'));
const db=openDatabase(join(root,'tangram.db')),store=new Store({db}),assets=new AssetStore(root);
const api=createApp({db,store,rootDir:root,assets});
const check=(name,value)=>{assert.ok(value,name);count++;console.log('ok '+name);};
const event={sender:{sender_type:'user',sender_id:{open_id:'ou_owner'}},message:{message_id:'om_fixture_image',chat_id:'oc_fixture',chat_type:'p2p',message_type:'image',content:JSON.stringify({image_key:'img_fixture'})}};
try {
  let failure;
  try {await transport.download('om_fixture_image','img_fixture');} catch(error){failure=error;}
  check('actual SDK binary endpoint preserves error code from JSON response stream',failure?.info?.apiCode===99991672&&failure.info.httpStatus===400);
  check('permission failure is actionable and not transient',failure.info.retryable===false&&failure.message.includes('im:message:readonly')&&failure.message.includes('发布'));
  check('raw API error text is not exposed by normalized failure',!JSON.stringify(failure.info).includes('sensitive_fixture'));
  bridge=new FeishuBridge({db,store,assets,config:{appId:'cli_fixture',allowedOpenIds:['ou_owner']},capture:body=>api['POST /api/capture']({body}),transport,log(){}});
  bridge.accept(event);const before=requests;await bridge.drain();
  const row=db.prepare('SELECT * FROM feishu_messages').get();
  check('missing permissions fail once instead of making three identical requests',row.status==='failed'&&row.attempts===1&&requests===before+1);
  check('failure response names required permission without claiming image is saved',notices.at(-1).includes('尚未下载到服务器')&&notices.at(-1).includes('im:message:readonly'));
  check('only structured diagnostic fields are persisted',JSON.parse(row.error).apiCode===99991672&&!row.error.includes('sensitive_fixture'));
  check('failed download creates no image note or asset',db.prepare('SELECT COUNT(*) c FROM nodes').get().c===0&&db.prepare('SELECT COUNT(*) c FROM assets').get().c===0);
  permitted=true;
  db.prepare("UPDATE feishu_messages SET status='queued',attempts=0,run_after=0 WHERE id=?").run(row.id);
  await bridge.drain();
  const saved=db.prepare('SELECT * FROM feishu_messages').get();
  const asset=db.prepare('SELECT * FROM assets').get();
  check('recovery reuses original message after permission is granted',saved.status==='done'&&!!saved.node_id&&db.prepare('SELECT COUNT(*) c FROM nodes').get().c===1);
  check('actual SDK success stream is stored byte for byte',readFileSync(assets.resolve(asset.hash,'.png')).equals(png));
  bridge.accept(event);await bridge.drain();
  check('redelivery after recovery still does not duplicate notes',db.prepare('SELECT COUNT(*) c FROM nodes').get().c===1&&notices.at(-1).includes('原图已保存'));
  const sendText=async(text,id)=>{bridge.accept({...event,message:{...event.message,message_id:id,message_type:'text',content:JSON.stringify({text})}});await bridge.drain();};
  await sendText('打开：'+saved.node_id,'om_open');
  check('actual SDK uploads original bytes and sends an image message',uploads===1&&imageSends===1);
  await sendText('看原图','om_view_image');
  check('repeated image viewing reuses this app upload key',uploads===1&&imageSends===2);
  console.log(JSON.stringify({passed:count,root}));
}finally{bridge?.stop();db.close();server.closeAllConnections();await new Promise(resolveClosed=>server.close(resolveClosed));}
