import { createHash } from 'node:crypto';
import { searchText } from '../search.mjs';
import { matchesPairing } from './feishu-config.mjs';
import { describeFeishuFailure, normalizeFeishuResourceError } from './feishu-errors.mjs';
import { listTrees } from '../tree.mjs';
import { navigationText, navigationCard, homeButtons, homeLink, buttonGroup, noteButtons, allowedCardCommand } from './feishu-ui.mjs';
import { FeishuNotes } from './feishu-notes.mjs';
import { DomainError } from '../lib/domain.mjs';

const HELP = '直接发送文字、截图或视频分享链接即可保存。图文放在同一条消息里会保存为一条笔记。\n浏览笔记：最近笔记、未归类、知识树和搜索。\n打开笔记后，“编辑笔记”修改正文或标题；“查看资料”查看原文、原图和提取材料；“更多操作”移动、重新整理或删除。\n编辑正文时发送编辑后的完整正文，预览后保存；发送“取消”返回。导航到其他页面会退出等待输入。\n知识树中的“新增内容”可在当前位置创建笔记或分类。“更多功能”中可进入分类管理和回收站。\n回复原收集消息或笔记卡片可补充原始材料；加“仅保存：”前缀可跳过自动整理。';
const digest = value => createHash('sha256').update(value).digest('hex');

export function parseFeishuMessage(message) {
  let content;
  try { content = JSON.parse(message.content); } catch { throw new Error('消息内容格式无效'); }
  if (message.message_type === 'text') return {text:String(content.text || '').replace(/@_user_\d+\s*/g, ''), images:[]};
  if (message.message_type === 'image' && typeof content.image_key === 'string') return {text:String(content.text||content.caption||''), images:[content.image_key]};
  if (message.message_type === 'post') {
    const post = Array.isArray(content.content) ? content : content.zh_cn || content.en_us || Object.values(content).find(v=>Array.isArray(v?.content));
    if (!post) throw new Error('暂不支持这种图文消息');
    const texts = post.title ? [String(post.title)] : [], images = [];
    for (const row of post.content) {
      const line = [];
      for (const item of row) {
        if (item.tag === 'text' || item.tag === 'md' || item.tag === 'markdown') line.push(String(item.text || item.content || ''));
        else if (item.tag === 'a') line.push(item.text && item.text !== item.href ? `${item.text} ${item.href || ''}` : String(item.href || item.text || ''));
        else if (item.tag === 'img' && typeof item.image_key === 'string') images.push(item.image_key);
        else if(item.tag==='at'&&item.user_name)line.push('@'+item.user_name);
        else if(item.tag==='emotion'&&item.emoji_type)line.push('['+item.emoji_type+']');
      }
      if (line.length) texts.push(line.join(''));
    }
    return {text:texts.join('\n'), images:[...new Set(images)]};
  }
  throw new Error('暂支持文字、图片和图文消息；视频请先发送分享链接');
}

export class FeishuBridge {
  constructor({db, store, config, capture, transport, assets=null, processor=null, now=Date.now, log=console.log}) {
    Object.assign(this,{db,store,config,capture,transport,assets,processor,now,log});
    db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_bindings (app_id TEXT PRIMARY KEY, open_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS feishu_messages (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, message_id TEXT NOT NULL, chat_id TEXT NOT NULL, open_id TEXT NOT NULL,
        envelope TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, run_after INTEGER NOT NULL,
        node_id TEXT, error TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS feishu_outbox (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, chat_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, run_after INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS feishu_views (id TEXT PRIMARY KEY, list_ids TEXT NOT NULL DEFAULT '[]', node_id TEXT, page INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS feishu_image_keys (app_id TEXT NOT NULL,asset_id TEXT NOT NULL,image_key TEXT NOT NULL,PRIMARY KEY(app_id,asset_id));
      CREATE TABLE IF NOT EXISTS feishu_sent_notes (app_id TEXT NOT NULL,message_id TEXT NOT NULL,chat_id TEXT NOT NULL,node_id TEXT NOT NULL,PRIMARY KEY(app_id,message_id));
      CREATE TABLE IF NOT EXISTS feishu_searches (id TEXT PRIMARY KEY,view_id TEXT NOT NULL,query TEXT NOT NULL);
    `);
    const viewColumns=new Set(db.prepare('PRAGMA table_info(feishu_views)').all().map(c=>c.name));
    if(!viewColumns.has('view_kind'))db.exec("ALTER TABLE feishu_views ADD COLUMN view_kind TEXT NOT NULL DEFAULT 'body'");
    if(!viewColumns.has('section'))db.exec('ALTER TABLE feishu_views ADD COLUMN section INTEGER NOT NULL DEFAULT 0');
    if(!viewColumns.has('tree_id'))db.exec('ALTER TABLE feishu_views ADD COLUMN tree_id TEXT');
    if(!viewColumns.has('list_kind'))db.exec("ALTER TABLE feishu_views ADD COLUMN list_kind TEXT NOT NULL DEFAULT ''");
    if(!viewColumns.has('list_page'))db.exec('ALTER TABLE feishu_views ADD COLUMN list_page INTEGER NOT NULL DEFAULT 0');
    if(!viewColumns.has('return_command'))db.exec("ALTER TABLE feishu_views ADD COLUMN return_command TEXT NOT NULL DEFAULT '最近'");
    if(!viewColumns.has('back_command'))db.exec("ALTER TABLE feishu_views ADD COLUMN back_command TEXT NOT NULL DEFAULT '帮助'");
    if(!viewColumns.has('search_query'))db.exec("ALTER TABLE feishu_views ADD COLUMN search_query TEXT NOT NULL DEFAULT ''");
    const outColumns=new Set(db.prepare('PRAGMA table_info(feishu_outbox)').all().map(c=>c.name));
    if(!outColumns.has('payload'))db.exec('ALTER TABLE feishu_outbox ADD COLUMN payload TEXT');
    this.notes=new FeishuNotes(this);
    db.prepare("UPDATE feishu_messages SET status='queued' WHERE app_id=? AND status='running'").run(config.appId);
    this.running=false; this.stopped=false;
  }

  key(messageId) {return digest(this.config.appId + ':' + messageId);}
  viewKey(row) {return digest(this.config.appId + ':' + row.chat_id + ':' + row.open_id);}
  outbox(id, chatId, text, payload=null) {
    this.db.prepare("INSERT OR IGNORE INTO feishu_outbox(id,app_id,chat_id,text,run_after,payload) VALUES(?,?,?,?,?,?)").run(id, this.config.appId, chatId, text, this.now(),payload?JSON.stringify(payload):null);
  }

  acceptCard(event) {
    const e=event?.event||event,openId=e?.operator?.open_id,chatId=e?.context?.open_chat_id,command=e?.action?.value?.command;
    if(!openId||!chatId||!allowedCardCommand(command))return {toast:{type:'error',content:'这个操作暂不可用。'}};
    const owner=this.db.prepare('SELECT open_id FROM feishu_bindings WHERE app_id=?').get(this.config.appId);
    if(!this.config.allowedOpenIds.includes(openId)&&owner?.open_id!==openId)return {toast:{type:'error',content:'请使用已绑定的账号。'}};
    // Only accept cards posted by this app to this already bound private chat.
    if(!this.db.prepare('SELECT 1 FROM feishu_messages WHERE app_id=? AND chat_id=? AND open_id=? LIMIT 1').get(this.config.appId,chatId,openId))return {toast:{type:'error',content:'请先在机器人单聊中发送“菜单”。'}};
    const token=e.token||event?.event_id||event?.header?.event_id;
    if(!token)return {toast:{type:'error',content:'操作标识缺失，请重新打开菜单。'}};
    this.accept({sender:{sender_type:'user',sender_id:{open_id:openId}},message:{message_id:'card_'+digest(token),chat_id:chatId,chat_type:'p2p',message_type:'text',content:JSON.stringify({text:command})}});
    return {toast:{type:'info',content:'已接收，请查看新的消息。'}};
  }

  // Only persist inside the SDK callback. Network work happens after its acknowledgement.
  accept(event) {
    const {sender,message} = event || {};
    if (this.stopped || sender?.sender_type !== 'user' || message?.chat_type !== 'p2p') return {ignored:true};
    const openId = sender.sender_id?.open_id;
    if (!openId || !message.message_id || !message.chat_id || typeof message.content !== 'string' || Buffer.byteLength(message.content)>1024*1024) return {ignored:true};
    const id = this.key(message.message_id);
    const owner = this.db.prepare('SELECT open_id FROM feishu_bindings WHERE app_id=?').get(this.config.appId);
    const allowed = this.config.allowedOpenIds.includes(openId) || owner?.open_id === openId;
    if (!allowed) {
      if (owner || this.config.allowedOpenIds.length || message.message_type !== 'text') return {ignored:true};
      let text;
      try {text=JSON.parse(message.content).text;} catch {return {ignored:true};}
      if (!matchesPairing(this.config,text,this.now())) return {ignored:true};
      this.store.transaction(()=>{
        this.db.prepare('INSERT INTO feishu_bindings VALUES(?,?,?)').run(this.config.appId,openId,this.now());
        this.outbox(id,message.chat_id,'绑定成功。'+HELP+(this.processor?'':'\n未配置模型时只保存原件，尚未启用 AI。'));
      });
      this.kick();
      return {bound:true};
    }
    if (message.message_type==='text') {
      try {if(/^绑定\s+/i.test(JSON.parse(message.content).text||''))return {ignored:true};} catch {return {ignored:true};}
    }
    const result = this.db.prepare(`INSERT OR IGNORE INTO feishu_messages
      (id,app_id,message_id,chat_id,open_id,envelope,status,run_after,created_at) VALUES(?,?,?,?,?,?,'queued',?,?)`)
      .run(id,this.config.appId,message.message_id,message.chat_id,openId,JSON.stringify(message),this.now(),this.now());
    this.kick();
    return {saved:result.changes>0,duplicate:!result.changes};
  }

  start() {this.timer=setInterval(()=>this.kick(),500);this.timer.unref();this.kick();}
  stop() {this.stopped=true;clearInterval(this.timer);}
  kick() {if (!this.stopped) setImmediate(()=>this.drain().catch(()=>this.log('[feishu] 后台任务暂未完成，将重试')));}

  async drain() {
    if (this.running || this.stopped) return;
    this.running=true;
    try {
      for (let n=0;n<10 && !this.stopped;n++) {
        const row=this.db.prepare("SELECT * FROM feishu_messages WHERE app_id=? AND status='queued' AND run_after<=? ORDER BY created_at LIMIT 1").get(this.config.appId,this.now());
        if (!row) break;
        this.db.prepare("UPDATE feishu_messages SET status='running',attempts=attempts+1 WHERE id=?").run(row.id);
        try {await this.process(row);}
        catch (error) {
          if(error instanceof DomainError){this.finish(row,error.message);continue;}
          const info=describeFeishuFailure(error);
          const attempts=row.attempts+1, dead=info.retryable===false || attempts>=3;
          this.store.transaction(()=>{
            this.db.prepare('UPDATE feishu_messages SET status=?,error=?,run_after=? WHERE id=?').run(dead?'failed':'queued',JSON.stringify({kind:info.kind,apiCode:info.apiCode||null,httpStatus:info.httpStatus||null}),this.now()+1000*2**attempts,row.id);
            if(dead)this.outbox(row.id+':failed:'+this.now(),row.chat_id,info.userMessage);
          });
        }
      }
      for (let n=0;n<10 && !this.stopped;n++) {
        const pending=this.db.prepare("SELECT * FROM feishu_outbox WHERE app_id=? AND status='queued' AND run_after<=? ORDER BY rowid LIMIT 1").get(this.config.appId,this.now());
        if(!pending)break;
        try {
          let payload=pending.payload?JSON.parse(pending.payload):null;
          if(payload?.type==='image') {
            const asset=this.db.prepare('SELECT hash FROM assets WHERE id=?').get(payload.assetId);
            if(!asset||!this.assets)throw new Error('image_not_available');
            let imageKey=this.db.prepare('SELECT image_key FROM feishu_image_keys WHERE app_id=? AND asset_id=?').get(this.config.appId,payload.assetId)?.image_key;
            if(!imageKey){const bytes=this.assets.read(asset.hash,this.assets.findExt(asset.hash));if(!bytes)throw new Error('image_not_available');imageKey=await this.transport.upload(bytes);this.db.prepare('INSERT OR REPLACE INTO feishu_image_keys VALUES(?,?,?)').run(this.config.appId,payload.assetId,imageKey);}
            payload={type:'image',imageKey,nodeId:payload.nodeId};
          }
          const sentId=await this.transport.send(pending.chat_id,pending.text,digest(pending.id).slice(0,32),payload);
          if(typeof sentId==='string'&&payload?.nodeId)this.db.prepare('INSERT OR IGNORE INTO feishu_sent_notes VALUES(?,?,?,?)').run(this.config.appId,sentId,pending.chat_id,payload.nodeId);
          this.db.prepare("UPDATE feishu_outbox SET status='sent' WHERE id=?").run(pending.id);
        } catch {
          const failed=pending.attempts>=7;
          this.db.prepare('UPDATE feishu_outbox SET attempts=attempts+1,status=?,run_after=? WHERE id=?').run(failed?'failed':'queued',this.now()+Math.min(60000,2000*2**pending.attempts),pending.id);
          if(failed&&pending.payload&&JSON.parse(pending.payload).type==='image')this.outbox(pending.id+':delivery-failed',pending.chat_id,'原图已保存在笔记中，但这次未能发回飞书。请检查应用的 im:resource 权限与网络，然后点击“查看原图”重试。');
        }
      }
    } finally {this.running=false;}
  }

  async process(row) {
    const message=JSON.parse(row.envelope);
    let parsed;
    try {parsed=parseFeishuMessage(message);} catch(e) {return this.finish(row,e.message);}
    const previousInput=this.notes.awaiting(row);
    // Text supplied to an editor is literal content (including “补充：...” or
    // command-like lines). Buttons, cancel and navigation deliberately exit it.
    const escapeInput=/^(?:取消|取消操作 [a-f0-9]{64}|上一级|帮助|浏览笔记|更多功能|使用说明|最近(?: \d+)?|未归类(?: \d+)?|知识树(?: \d+)?|回收站(?: \d+)?|打开[：: ]+\S+)$/.test(navigationText(parsed.text));
    const literalInput=previousInput&&previousInput.kind!=='create'&&!message.message_id.startsWith('card_')&&!escapeInput;
    if(!literalInput&&this.store.transaction(()=>{if(!this.command(row,parsed))return false;this.notes.cancelInput(previousInput?.id);return true;}))return;
    const context=this.store.transaction(()=>this.notes.input(row,parsed));
    if(context?.handled)return;
    // Explicit Feishu reply relationship joins a caption to its original capture.
    // Separate nearby messages are kept separate to avoid combining unrelated notes.
    if(!context?.create&&!parsed.images.length&&parsed.text.trim()&&message.parent_id) {
      const original=this.db.prepare("SELECT node_id FROM feishu_messages WHERE app_id=? AND message_id=? AND chat_id=? AND open_id=? AND node_id IS NOT NULL").get(this.config.appId,message.parent_id,row.chat_id,row.open_id)||this.db.prepare('SELECT node_id FROM feishu_sent_notes WHERE app_id=? AND message_id=? AND chat_id=?').get(this.config.appId,message.parent_id,row.chat_id);
      const node=original?.node_id?this.db.prepare('SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL').get(original.node_id):null;
      if(node){this.store.transaction(()=>{
        this.store.apply({type:'node.update',id:node.id,raw_text:[node.raw_text,parsed.text].filter(Boolean).join('\n\n'),actor:'user'});
        this.store.apply({type:'material.record',id:'mat_reply_'+row.id,nodeId:node.id,kind:'source',text:parsed.text,metadata:{channel:'feishu',messageId:row.message_id,parentId:message.parent_id},actor:'user'});
        this.finish(row,'已把回复文字补充到原笔记，原图保留。在“查看资料”中查看原文，在“更多操作”中重新整理。',node.id,[['查看笔记','打开：'+node.id],homeLink]);
      });return;}
    }
    const saveOnly=/^仅保存[：:\s]/.test(parsed.text);
    const text=parsed.text.replace(/^仅保存[：:\s]*/, '');
    const items=[];
    if (text.trim()) items.push({kind:'text',text,group:'one',parentId:context?.parentId||undefined});
    if(parsed.images.length>9)return this.finish(row,'一次最多收录 9 张图片，请分次发送。');
    for(const imageKey of parsed.images) {
      const data=await this.transport.download(row.message_id,imageKey);
      if(!Buffer.isBuffer(data) || data.length>10*1024*1024)throw new Error('image_limit');
      items.push({kind:'image',data:data.toString('base64'),encoding:'base64',group:'one',title:text.trim().slice(0,40)||'飞书截图',parentId:context?.parentId||undefined});
    }
    if(!items.length)return this.finish(row,'这条消息没有可保存的文字或图片。');
    this.store.transaction(()=>{
      const result=this.capture({items,requestId:'fs_'+row.id,saveOnly:true,summarize:false});
      const nodeId=result.results[0].nodeId;
      if(context?.create){if(context.parentId){this.notes.live(context.parentId);this.store.apply({type:'node.update',id:nodeId,status:'active',actor:'user'});}this.db.prepare("UPDATE feishu_operations SET status='done',node_id=? WHERE id=?").run(nodeId,context.create.id);}
      const source={channel:'feishu',appId:this.config.appId,chatId:row.chat_id,messageId:row.message_id};
      this.store.apply({type:'material.record',id:'mat_source_'+row.id,nodeId,kind:'source',text:'',metadata:source,actor:'system'});
      const queued=!saveOnly&&this.processor?.enqueue(nodeId,source,{requestKey:row.id});
      const suffix=saveOnly?'已按要求仅保存原始材料。':queued?.queued?'正在后台提取并整理，完成后会在这里通知。':/https?:\/\//i.test(text)?'链接已保留，网页正文和视频解析尚未启用；请先配置处理模型。':parsed.images.length?'原图已保存，AI 提取尚未启用；请先配置处理模型。':'原文已保存，AI 总结尚未启用；请先配置处理模型。';
      const details=text.trim()?`\n随附文字已保存（${Array.from(text).length} 字），可在笔记的“查看资料”中查看。`:'';
      this.finish(row,`${context?.notice?context.notice+'\n':''}已保存到${context?.parentId?'：'+this.notes.location(context.parentId):'未归类'}。${suffix}${details}`,nodeId,[['查看笔记','打开：'+nodeId],homeLink]);
    });
  }

  finish(row,text,nodeId=null,buttons=null,title='笔记助手',back='帮助') {
    this.store.transaction(()=>{
      this.db.prepare('INSERT INTO feishu_views(id,back_command) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET back_command=excluded.back_command').run(this.viewKey(row),back);
      this.db.prepare("UPDATE feishu_messages SET status='done',node_id=?,error=NULL WHERE id=?").run(nodeId,row.id);
      this.outbox(row.id,row.chat_id,text,{type:'interactive',nodeId,card:navigationCard(title,text,buttons||homeButtons)});
    });
  }

  command(row,parsed) {
    if(this.notes.command(row,parsed))return true;
    if(parsed.images.length)return false;
    const text=navigationText(parsed.text), key=this.viewKey(row);
    if(/^(帮助|help)$/i.test(text)){
      this.db.prepare("INSERT INTO feishu_views(id,list_kind) VALUES(?,'home') ON CONFLICT(id) DO UPDATE SET list_kind='home',node_id=NULL").run(key);
      this.finish(row,'直接发送文字、图片或分享链接，随手保存知识。\n浏览和搜索已有笔记，或指定位置新增内容。',null,homeButtons,'笔记助手');return true;
    }
    if(text==='浏览笔记'){this.finish(row,'选择浏览方式，或搜索笔记正文与原始材料。',null,[buttonGroup('浏览',[['最近笔记','最近'],['未归类','未归类'],['知识树','知识树'],['搜索笔记','搜索笔记']]),buttonGroup('导航',[homeLink])],'浏览笔记');return true;}
    if(text==='更多功能'){this.finish(row,'管理知识分类、恢复删除内容，或查看使用方法。',null,[buttonGroup('管理与帮助',[['分类管理','知识树'],['回收站','回收站'],['使用说明','使用说明']]),buttonGroup('导航',[homeLink])],'更多功能');return true;}
    if(text==='使用说明'){this.finish(row,HELP,null,[['返回更多功能','更多功能'],homeLink],'使用说明','更多功能');return true;}
    const add=/^新增菜单[：: ]+([A-Za-z0-9_:-]+)$/.exec(text);
    if(add){const id=add[1]==='_root'?null:add[1];if(id)this.notes.live(id);const back=id?'浏览：'+id:'知识树';this.finish(row,`新增位置：${id?this.notes.location(id):'知识树根目录'}\n选择要创建的内容。根目录新增的普通笔记会放入未归类。`,null,[buttonGroup('新增内容',[['新增笔记','新增笔记 '+add[1]],['新建分类','新建分类 '+add[1]]]),buttonGroup('导航',[['返回当前位置',back],homeLink])],'新增内容',back);return true;}
    const menu=/^(资料|笔记更多)[：: ]+([A-Za-z0-9_:-]+)$/.exec(text);
    if(menu){const node=this.notes.live(menu[2]);if(node.is_folder){this.showTree(row,node.id);return true;}this.focusNote(row,node);
      const materials=menu[1]==='资料',images=this.imageAssets(node.id),draft=this.db.prepare('SELECT 1 FROM note_drafts WHERE node_id=? LIMIT 1').get(node.id),extracted=this.db.prepare("SELECT 1 FROM note_materials WHERE node_id=? AND kind<>'source' AND text<>'' LIMIT 1").get(node.id);
      const actions=materials?[...(node.raw_text?[['配文 / 原文','配文 '+node.id]]:[]),...(images.length?[['查看原图','图片 '+node.id]]:[]),...(extracted?[['提取材料','原始材料 '+node.id]]:[]),...(draft?[['候选草稿','草稿 '+node.id]]:[])]:[['移动笔记','归类 '+node.id],['重新整理','整理 '+node.id],['处理状态','状态 '+node.id],['删除笔记','删除 '+node.id,'danger']];
      this.finish(row,`${node.title}\n${materials?(actions.length?'选择要查看的资料。':'这条笔记暂无额外资料。'):'选择当前笔记的操作。删除后可从回收站恢复。'}`,node.id,[buttonGroup(materials?'资料':'笔记操作',actions),buttonGroup('导航',[['返回笔记','打开：'+node.id],homeLink])],materials?'查看资料':'更多操作','打开：'+node.id);return true;
    }
    if(/^知识树(?: \d+)?$/.test(text)){this.showTree(row,null,Number(text.split(' ')[1]||1)-1);return true;}
    const browse=/^浏览[：: ]+([A-Za-z0-9_:-]+)(?: (\d+))?$/.exec(text);
    if(browse){this.showTree(row,browse[1],Math.max(0,Number(browse[2]||1)-1));return true;}
    const read=/^阅读 ([A-Za-z0-9_:-]+) (body|caption|images|materials|draft|chapter) (\d+) (\d+)$/.exec(text);
    if(read){const node=this.db.prepare("SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived' AND is_folder=0").get(read[1]);if(node)this.showNote(row,node,{kind:read[2],section:Number(read[3]),page:Number(read[4])});else this.finish(row,'这条笔记已不存在，请重新打开最近笔记。');return true;}
    const chapters=/^章节目录 ([A-Za-z0-9_:-]+) (\d+)$/.exec(text);
    if(chapters){this.showChapters(row,this.notes.live(chapters[1]),Number(chapters[2])-1);return true;}
    if(text==='上一级'){
      const view=this.db.prepare('SELECT back_command FROM feishu_views WHERE id=?').get(key);
      return this.command(row,{text:view?.back_command||'帮助',images:[]});
    }
    if(/^补充[：:]/.test(text)) {
      const view=this.db.prepare('SELECT node_id FROM feishu_views WHERE id=?').get(key);
      const node=view?.node_id?this.db.prepare("SELECT id FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived'").get(view.node_id):null;
      const supplement=text.replace(/^补充[：:]\s*/,'').trim();
      if(!node||!supplement){this.finish(row,'请先打开要补充的笔记，再发送“补充：字幕或文字”。');return true;}
      this.store.transaction(()=>{
        this.store.apply({type:'material.record',id:'mat_supplement_'+row.id,nodeId:node.id,kind:'transcript',text:supplement,metadata:{basis:'user-supplied'},engine:'user',actor:'user'});
        this.finish(row,'补充材料已保存。发送“整理”可基于补充材料重新生成概要，原视频链接保留。');
      });return true;
    }
    const action=/^(整理|状态|目录|原始材料|配文|图片|草稿|采纳草稿)(?:[：:\s]+(\S+))?$/.exec(text),chapter=/^第\s*(\d+)\s*章$/.exec(text);
    if(action||chapter) {
      const view=this.db.prepare('SELECT * FROM feishu_views WHERE id=?').get(key);
      const arg=action?.[2],id=arg?(/^\d{1,2}$/.test(arg)?JSON.parse(view?.list_ids||'[]')[Number(arg)-1]:arg):view?.node_id;
      const node=id?this.db.prepare("SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived' AND is_folder=0").get(id):null;
      if(!node){this.finish(row,'请先发送“最近”，再发送“打开：编号”选择笔记。');return true;}
      const kind=action?.[1];
      if(kind==='整理') {
        this.focusNote(row,node);
        const queued=this.processor?.enqueue(id,{channel:'feishu',appId:this.config.appId,chatId:row.chat_id,messageId:row.message_id},{explicit:true,requestKey:'manual_'+row.id});
        this.finish(row,queued?.queued?'已加入整理队列，原件保留，完成后会通知。':queued?.reason||'尚未配置模型，原始材料已保存。',id,[['查看状态','状态 '+id],['返回笔记','打开：'+id]],node.title,'笔记更多 '+id);return true;
      }
      if(kind==='状态') {
        const p=this.processor?.status(id),names={queued:'排队中',running:'处理中',done:'已完成',link_only:'链接已保存，尚无可读取的字幕或音频',review:'候选草稿待查看',needs_input:'需要补充或配置',failed:'处理未完成',cancelled:'已取消'};
        this.focusNote(row,node);this.finish(row,p?`处理状态：${names[p.status]||p.status}${p.error?'\n'+p.error:''}`:'这条笔记目前仅保存了原始材料。',id,[...(p&&['queued','running'].includes(p.status)?[['刷新状态','状态 '+id]]:[]),['返回笔记','打开：'+id]],node.title,'笔记更多 '+id);return true;
      }
      if(kind==='目录') {
        this.showChapters(row,node);return true;
      }
      if(kind==='采纳草稿') {
        const draft=this.db.prepare('SELECT * FROM note_drafts WHERE node_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(id);
        if(draft)this.store.transaction(()=>{this.store.apply({type:'node.summarize',id,summary_md:draft.body_md,model:'user-accepted-draft',actor:'user'});this.db.prepare("UPDATE processing_tasks SET status='done' WHERE node_id=? AND status='review'").run(id);});
        this.finish(row,draft?'已按你的指令采纳最新草稿，原始材料保留。':'没有可采纳的候选草稿。',id,[['查看笔记','打开：'+id],['返回资料','资料 '+id]],node.title,'资料 '+id);return true;
      }
      this.showNote(row,node,{kind:chapter?'chapter':kind==='草稿'?'draft':kind==='配文'?'caption':kind==='图片'?'images':'materials',section:Number(chapter?.[1]||0),page:0});return true;
    }
    const list=/^(最近|未归类)(?:\s+(\d+))?$/.exec(text), find=/^查找[：:]\s*(.+)$/.exec(text),results=/^搜索结果 ([a-f0-9]{64}) (\d+)$/.exec(text);
    if(list||find||results){const query=results?this.db.prepare('SELECT query FROM feishu_searches WHERE id=? AND view_id=?').get(results[1],key)?.query:find?.[1];if(results&&!query){this.finish(row,'这次搜索已不可用，请重新搜索。',null,[['搜索笔记','搜索笔记'],homeLink]);return true;}this.showList(row,list?.[1]||'search',Number(list?.[2]||results?.[2]||1)-1,query||'');return true;}
    const open=/^打开[：:\s]+(\S+)$/.exec(text), turn=/^(下一页|上一页)$/.exec(text);
    if(open || turn) {
      const view=this.db.prepare('SELECT * FROM feishu_views WHERE id=?').get(key);
      if(turn&&view?.list_kind==='tree'){this.showTree(row,view.tree_id,(view.list_page||0)+(turn[1]==='下一页'?1:-1));return true;}
      if(turn&&['最近','未归类','search'].includes(view?.list_kind)){this.showList(row,view.list_kind,(view.list_page||0)+(turn[1]==='下一页'?1:-1),view.search_query);return true;}
      const id=open ? (/^\d{1,2}$/.test(open[1])?JSON.parse(view?.list_ids||'[]')[Number(open[1])-1]:open[1]) : view?.node_id;
      if(open&&/^\d{1,2}$/.test(open[1])&&view?.list_kind==='tree'&&id){const item=this.db.prepare('SELECT is_folder FROM nodes WHERE id=? AND deleted_at IS NULL').get(id),children=this.db.prepare("SELECT 1 FROM edges WHERE dst_id=? AND rel='part_of' AND status='active' AND deleted_at IS NULL LIMIT 1").get(id);if(item?.is_folder||children){this.showTree(row,id);return true;}}
      const node=id?this.db.prepare("SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived' AND is_folder=0").get(id):null;
      if(!node){const folder=id?this.db.prepare("SELECT id FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived'").get(id):null;if(folder){this.showTree(row,id);return true;}this.finish(row,'请先发送“最近”，再发送“打开：编号”。');return true;}
      this.showNote(row,node,{kind:open?'body':view.view_kind,section:open?0:view.section,page:open?0:(view.page||0)+(turn[1]==='下一页'?1:-1)});return true;
    }
    return false;
  }
  showList(row,kind,page=0,query='') {
    const searchKey=digest(this.viewKey(row)+':'+query);
    if(kind==='search')this.db.prepare('INSERT OR IGNORE INTO feishu_searches VALUES(?,?,?)').run(searchKey,this.viewKey(row),query);
    const clause="deleted_at IS NULL AND status<>'archived' AND is_folder=0"+(kind==='未归类'?" AND status='inbox'":'');
    const hits=kind==='search'?searchText(this.db,query,{limit:100}).map(hit=>this.db.prepare("SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived' AND is_folder=0").get(hit.id)).filter(Boolean):null;
    const total=hits?hits.length:this.db.prepare('SELECT count(*) c FROM nodes WHERE '+clause).get().c,pages=Math.max(1,Math.ceil(total/8));page=Math.max(0,Math.min(pages-1,page));
    const rows=hits?hits.slice(page*8,page*8+8):this.db.prepare('SELECT * FROM nodes WHERE '+clause+' ORDER BY created_at DESC,id DESC LIMIT 8 OFFSET ?').all(page*8);
    this.db.prepare('INSERT INTO feishu_views(id,list_ids,list_kind,list_page,search_query) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET list_ids=excluded.list_ids,list_kind=excluded.list_kind,list_page=excluded.list_page,search_query=excluded.search_query').run(this.viewKey(row),JSON.stringify(rows.map(n=>n.id)),kind,page,query);
    const turn=n=>(kind==='search'?'搜索结果 '+searchKey:kind)+' '+n,pagination=[];
    if(page>0)pagination.push(['上一页',turn(page)]);if(page<pages-1)pagination.push(['下一页',turn(page+2)]);
    this.finish(row,(kind==='search'?`搜索：${query}\n\n`:'')+(rows.length?rows.map((n,i)=>`${i+1}. ${n.title}`).join('\n')+'\n点击打开，也可发送“打开：1”。':'没有找到笔记。')+`\n\n第 ${page+1}/${pages} 页`,null,[buttonGroup('选择笔记',rows.map((n,i)=>[`${i+1}. ${n.title}`,'打开：'+n.id]),1),buttonGroup('翻页',pagination),buttonGroup('导航',[[kind==='search'?'重新搜索':'返回浏览',kind==='search'?'搜索笔记':'浏览笔记'],...(kind==='search'?[['返回浏览','浏览笔记']]:[]),homeLink])],kind==='search'?'搜索结果':kind+'笔记','浏览笔记');
  }
  focusNote(row,node) {
    const key=this.viewKey(row),view=this.db.prepare('SELECT * FROM feishu_views WHERE id=?').get(key);
    let back=view?.node_id===node.id&&view.list_kind==='note'?view.return_command:null;
    const listed=JSON.parse(view?.list_ids||'[]').includes(node.id);
    if(!back&&listed&&view?.list_kind==='tree')back=view.tree_id?`浏览 ${view.tree_id} ${view.list_page+1}`:`知识树 ${view.list_page+1}`;
    if(!back&&listed&&['最近','未归类','search'].includes(view?.list_kind))back=(view.list_kind==='search'?'搜索结果 '+digest(key+':'+view.search_query):view.list_kind)+' '+(view.list_page+1);
    if(!back){const parent=this.notes.parent(node.id);back=parent?'浏览：'+parent:'未归类';}
    this.db.prepare("INSERT INTO feishu_views(id,node_id,list_kind,return_command) VALUES(?,?,'note',?) ON CONFLICT(id) DO UPDATE SET node_id=excluded.node_id,list_kind='note',return_command=excluded.return_command").run(key,node.id,back);
    return back;
  }
  showChapters(row,node,page=0) {
    this.focusNote(row,node);
    const all=(node.body_md||'').split('\n').filter(line=>/^##\s+\d+\./.test(line)),pages=Math.max(1,Math.ceil(all.length/8));page=Math.max(0,Math.min(pages-1,page));
    const titles=all.slice(page*8,page*8+8),pagination=[];
    if(page>0)pagination.push(['上一页',`章节目录 ${node.id} ${page}`]);if(page<pages-1)pagination.push(['下一页',`章节目录 ${node.id} ${page+2}`]);
    this.finish(row,titles.length?`${node.title}\n\n${titles.map(line=>line.replace(/^##\s+/,'' )).join('\n')}\n\n第 ${page+1}/${pages} 页`:'这条笔记还没有生成章节目录。',node.id,[buttonGroup('选择章节',titles.map((line,i)=>[line.replace(/^##\s+/,''),`阅读 ${node.id} chapter ${page*8+i+1} 0`]),1),buttonGroup('翻页',pagination),buttonGroup('导航',[['返回笔记','打开：'+node.id],homeLink])],'章节目录','打开：'+node.id);
  }
  showNote(row,node,{kind='body',section=0,page=0}={}) {
    const origin=this.focusNote(row,node);
    const images=this.imageAssets(node.id);
    const emitImages=(kind==='images'||kind==='body'||kind==='materials')&&page===0;
    if(emitImages&&this.assets)for(const image of images)this.outbox(row.id+':image:'+image.id,row.chat_id,'',{type:'image',assetId:image.id,nodeId:node.id});
    let text=node.body_md||node.raw_text||(images.length?'这条笔记保留了原图，图片会单独出现在聊天中。若未收到，可以点击“查看原图”重试。':'这条笔记暂无正文。');
    if(kind==='body'&&images.length&&node.raw_text&&node.raw_text!==node.body_md){const caption=Array.from(node.raw_text);text='【随附文字 / 原文】\n'+caption.slice(0,600).join('')+(caption.length>600?'\n（完整原文请点击“配文 / 原文”）':'')+'\n\n【笔记正文】\n'+text;}
    if(kind==='caption')text=node.raw_text||'这条消息没有附带文字，原图仍保留。图片中的文字请查看“提取材料”。';
    if(kind==='images')text=images.length?`正在发送 ${images.length} 张原图，图片会单独出现在聊天中，可以直接点开。`:'这条笔记没有原图。';
    if(kind==='draft')text=this.db.prepare('SELECT body_md FROM note_drafts WHERE node_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(node.id)?.body_md||'没有候选草稿。';
    if(kind==='materials')text=[node.raw_text?'【随附文字 / 原文】\n'+node.raw_text:'',...this.db.prepare("SELECT kind,text FROM note_materials WHERE node_id=? AND kind<>'source' ORDER BY created_at,id").all(node.id).filter(m=>m.text).map(m=>`【${m.kind==='ocr'?'图片文字提取':'补充 / 提取材料'}】\n${m.text}`)].filter(Boolean).join('\n\n')||(images.length?'本条暂无提取文字，原图随消息发送。':'没有保存额外材料。');
    if(kind==='chapter') {
      const parts=text.split(/(?=^##\s+\d+\.)/m).filter(part=>/^##\s+\d+\./.test(part));
      text=parts[section-1]||'没有找到这一章，请发送“目录”查看章节。';
    }
    const chars=Array.from(text),pages=Math.max(1,Math.ceil(chars.length/2000));page=Math.max(0,Math.min(pages-1,page));
    this.db.prepare("INSERT INTO feishu_views(id,node_id,page,view_kind,section) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET node_id=excluded.node_id,page=excluded.page,view_kind=excluded.view_kind,section=excluded.section,list_kind='note'").run(this.viewKey(row),node.id,page,kind,section);
    const pagination=[...(page>0?[['上一页',`阅读 ${node.id} ${kind} ${section} ${page-1}`]]:[]),...(page<pages-1?[['下一页',`阅读 ${node.id} ${kind} ${section} ${page+1}`]]:[])];
    const body=kind==='body',chapter=kind==='chapter',back=body?origin:chapter?`章节目录 ${node.id} ${Math.ceil(section/8)}`:'资料 '+node.id;
    const chapters=(node.body_md||'').split('\n').filter(line=>/^##\s+\d+\./.test(line));
    const buttons=[buttonGroup('翻页',pagination),buttonGroup(body?'笔记操作':'资料操作',body?[...noteButtons(node.id),...(chapters.length?[['阅读目录','目录 '+node.id]]:[])]:kind==='draft'&&this.db.prepare('SELECT 1 FROM note_drafts WHERE node_id=? LIMIT 1').get(node.id)?[['采纳草稿','采纳草稿 '+node.id,'primary']]:[]),buttonGroup('导航',[[body?'返回列表':chapter?'返回目录':'返回资料',back],homeLink])];
    this.finish(row,`${node.title}\n\n${chars.slice(page*2000,(page+1)*2000).join('')}\n\n第 ${page+1}/${pages} 页${pages>1?' · 发送“下一页”或“上一页”':''}`,node.id,buttons,node.title,back);
  }

  imageAssets(id) {
    return this.db.prepare("SELECT a.* FROM node_assets na JOIN assets a ON a.id=na.asset_id WHERE na.node_id=? AND na.deleted_at IS NULL AND a.mime LIKE 'image/%' ORDER BY na.ord").all(id);
  }

  showTree(row,id=null,page=0) {
    const node=id?this.db.prepare("SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived'").get(id):null;
    if(id&&!node){this.finish(row,'这个位置已不存在，请重新打开知识树。');return;}
    const all=id?this.db.prepare("SELECT n.*,(SELECT count(*) FROM edges c WHERE c.dst_id=n.id AND c.rel='part_of' AND c.status='active' AND c.deleted_at IS NULL) childCount FROM edges e JOIN nodes n ON n.id=e.src_id WHERE e.dst_id=? AND e.rel='part_of' AND e.status='active' AND e.deleted_at IS NULL AND n.deleted_at IS NULL AND n.status<>'archived' ORDER BY n.is_folder DESC,n.title,n.id").all(id):listTrees(this.db).trees;
    const pages=Math.max(1,Math.ceil(all.length/8));page=Math.max(0,Math.min(pages-1,page));const rows=all.slice(page*8,page*8+8);
    const breadcrumb=[];let at=node;const seen=new Set();
    while(at&&!seen.has(at.id)&&breadcrumb.length<15){seen.add(at.id);breadcrumb.unshift(at.title);const p=this.db.prepare("SELECT dst_id FROM edges WHERE src_id=? AND rel='part_of' AND status='active' AND deleted_at IS NULL LIMIT 1").get(at.id);at=p?this.db.prepare('SELECT id,title FROM nodes WHERE id=? AND deleted_at IS NULL').get(p.dst_id):null;}
    this.db.prepare("INSERT INTO feishu_views(id,list_ids,list_kind,list_page,tree_id) VALUES(?,?,'tree',?,?) ON CONFLICT(id) DO UPDATE SET list_ids=excluded.list_ids,list_kind='tree',list_page=excluded.list_page,tree_id=excluded.tree_id").run(this.viewKey(row),JSON.stringify(rows.map(n=>n.id)),page,id);
    const items=rows.map((n,i)=>[`${i+1}. ${n.title}`,((n.is_folder||n.isFolder||n.childCount)?'浏览：':'打开：')+n.id]),pagination=[],actions=[];
    const treePage=n=>id?`浏览 ${id} ${n}`:`知识树 ${n}`;
    if(page>0)pagination.push(['上一页',treePage(page)]);if(page<pages-1)pagination.push(['下一页',treePage(page+2)]);
    if(node&&!node.is_folder&&(node.body_md||node.raw_text||this.imageAssets(id).length))actions.push(['阅读本节点笔记','打开：'+id]);
    const back=id?(this.notes.parent(id)?'浏览：'+this.notes.parent(id):'知识树'):'浏览笔记';
    actions.push(['新增内容','新增菜单 '+(id||'_root')]);
    if(node)actions.push([node.is_folder?'管理分类':'编辑笔记','编辑 '+id]);
    const text=(breadcrumb.length?'知识树 / '+breadcrumb.join(' / '):'知识树')+'\n\n'+(rows.length?rows.map((n,i)=>`${i+1}. ${n.is_folder||n.isFolder||n.childCount?'▸':'·'} ${n.title}${n.childCount?'（'+n.childCount+' 项）':''}`).join('\n'):'这里暂时没有下级内容。')+`\n\n第 ${page+1}/${pages} 页 · 点击进入，也可说“打开第一条”。\n随手收录的内容在“未归类”中，之后再手动整理。`;
    this.finish(row,text,null,[buttonGroup('选择分类或笔记',items,1),buttonGroup('翻页',pagination),buttonGroup('当前位置',actions),buttonGroup('导航',[[id?'上一级':'返回浏览',back],homeLink])],node?.title||'知识结构',back);
  }
}

export function createFeishuTransport(client) {
  return {
    async send(chatId,text,uuid,payload=null) {
      const type=payload?.type||'text',content=type==='interactive'?payload.card:type==='image'?{image_key:payload.imageKey}:{text};
      const result=await client.im.message.create({params:{receive_id_type:'chat_id'},data:{receive_id:chatId,msg_type:type,content:JSON.stringify(content),uuid}});
      if(result.code!==0)throw new Error('send_failed');
      return result.data?.message_id;
    },
    async upload(bytes) {
      const result=await client.im.image.create({data:{image_type:'message',image:bytes}});
      const key=result?.image_key||result?.data?.image_key;
      if(!key)throw new Error('image_upload_failed');return key;
    },
    async download(messageId,key) {
      try {
        const result=await client.im.messageResource.get({path:{message_id:messageId,file_key:key},params:{type:'image'}});
        const stream=result.getReadableStream();
        const timer=setTimeout(()=>stream.destroy(new Error('download_timeout')),30000);
        try {
          const chunks=[];let size=0;
          for await(const chunk of stream){size+=chunk.length;if(size>10*1024*1024){stream.destroy();throw new Error('image_limit');}chunks.push(Buffer.from(chunk));}
          return Buffer.concat(chunks);
        } finally {clearTimeout(timer);}
      } catch(error) {throw await normalizeFeishuResourceError(error);}
    }
  };
}

export async function startFeishu({db,store,config,capture,assets=null,processor=null,log=console.log}) {
  const lark=await import('@larksuiteoapi/node-sdk');
  const quiet={debug(){},trace(){},info(){},warn(){log('[feishu] 连接状态变化，请检查飞书应用配置');},error(){log('[feishu] 飞书请求暂未成功，请检查凭证、权限及网络');}};
  const client=new lark.Client({appId:config.appId,appSecret:config.appSecret,appType:lark.AppType.SelfBuild,domain:lark.Domain.Feishu,logger:quiet});
  const transport=createFeishuTransport(client);
  const bridge=new FeishuBridge({db,store,config,capture,transport,assets,processor,log});
  const ws=new lark.WSClient({appId:config.appId,appSecret:config.appSecret,logger:quiet,domain:lark.Domain.Feishu});
  bridge.start();
  await ws.start({eventDispatcher:new lark.EventDispatcher({}).register({'im.message.receive_v1':event=>bridge.accept(event),'card.action.trigger':event=>bridge.acceptCard(event)})});
  log('[feishu] 长连接客户端已启动；请在飞书后台确认连接状态后保存事件订阅');
  return {bridge,ws,stop(){bridge.stop();ws.close?.();}};
}
