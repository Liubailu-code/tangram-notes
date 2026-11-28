import {createHash} from 'node:crypto';
import {DomainError} from '../lib/domain.mjs';
import {listTrees} from '../tree.mjs';
import {homeLink,buttonGroup,navigationText} from './feishu-ui.mjs';

const fail=message=>{throw new DomainError('feishu_note_action',message);};
const short=(text,n=1200)=>Array.from(String(text||'')).slice(0,n).join('');
const TTL=30*60*1000;

export class FeishuNotes {
  constructor(bridge){
    this.b=bridge;this.db=bridge.db;this.store=bridge.store;
    this.db.exec(`CREATE TABLE IF NOT EXISTS feishu_operations (
      id TEXT PRIMARY KEY,app_id TEXT NOT NULL,chat_id TEXT NOT NULL,open_id TEXT NOT NULL,
      kind TEXT NOT NULL,node_id TEXT,base_json TEXT NOT NULL,payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL)`);
  }
  owned(row){return [this.b.config.appId,row.chat_id,row.open_id];}
  parent(id){return this.db.prepare("SELECT dst_id FROM edges WHERE src_id=? AND rel='part_of' AND status='active' AND deleted_at IS NULL LIMIT 1").get(id)?.dst_id||null;}
  live(id){const n=id?this.db.prepare("SELECT * FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived'").get(id):null;if(!n)fail('目标笔记或分类已不存在，请重新打开。');return n;}
  target(row,arg){
    const v=this.db.prepare('SELECT * FROM feishu_views WHERE id=?').get(this.b.viewKey(row));
    const id=arg?(/^\d{1,2}$/.test(arg)?JSON.parse(v?.list_ids||'[]')[Number(arg)-1]:arg):v?.node_id;
    if(!id)fail('请先打开要操作的笔记，再点击“编辑笔记”。');return this.live(id);
  }
  awaiting(row){return this.db.prepare("SELECT * FROM feishu_operations WHERE app_id=? AND chat_id=? AND open_id=? AND status='input' AND expires_at>? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(...this.owned(row),this.b.now());}
  cancelInput(id){if(id)this.db.prepare("UPDATE feishu_operations SET status='cancelled' WHERE id=? AND status='input'").run(id);}
  currentOp(row){
    const input=this.awaiting(row);if(input)return input;
    const back=this.db.prepare('SELECT back_command FROM feishu_views WHERE id=?').get(this.b.viewKey(row))?.back_command;
    const match=/^(?:取消操作|分类浏览) ([a-f0-9]{64})(?: |$)/.exec(back||'');
    return match?this.op(row,match[1]):null;
  }
  newOp(row,kind,nodeId=null,base={},payload={},status='input'){
    this.db.prepare("UPDATE feishu_operations SET status='cancelled' WHERE app_id=? AND chat_id=? AND open_id=? AND status='input'").run(...this.owned(row));
    const id=createHash('sha256').update(row.id+':'+kind+':'+(nodeId||'')).digest('hex');
    this.db.prepare('INSERT OR IGNORE INTO feishu_operations VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,...this.owned(row),kind,nodeId,JSON.stringify(base),JSON.stringify(payload),status,this.b.now()+TTL,this.b.now());
    return this.op(row,id);
  }
  op(row,id){
    const op=this.db.prepare('SELECT * FROM feishu_operations WHERE id=? AND app_id=? AND chat_id=? AND open_id=?').get(id,...this.owned(row));
    if(!op)fail('这个操作不属于当前账号或聊天，请重新打开笔记。');
    if(op.expires_at<=this.b.now())fail('这个操作已过期，请重新打开笔记再操作。');
    return op;
  }
  back(n){return n?(n.is_folder?'浏览：':'打开：')+n.id:'帮助';}
  done(row,text,n=null,buttons=null,back=this.back(n)){
    this.b.finish(row,text,n?.id||null,buttons||[...(n?[[n.is_folder?'查看分类':'查看笔记',this.back(n)],['继续编辑','编辑 '+n.id]]:[]),homeLink],n?.title||'笔记管理',back);
  }
  prompt(row,op){
    const n=op.node_id?this.live(op.node_id):null,base=JSON.parse(op.base_json);
    const cancel=[['取消','取消操作 '+op.id]];
    if(op.kind==='search'){this.done(row,'请发送要查找的关键词，将搜索笔记正文和原始材料。\n发送“取消”返回浏览笔记。',null,cancel,'取消操作 '+op.id);return;}
    if(op.kind==='create'){this.done(row,`直接发送下一条文字、图片或图文，即会新建笔记。\n保存位置：${base.parentId?this.location(base.parentId):'未归类'}。\n本次位置选择 30 分钟内有效。`,null,cancel,'取消操作 '+op.id);return;}
    if(op.kind==='folder'){this.done(row,`请回复新分类的名称（最多 120 字）。\n上级：${base.parentId?this.location(base.parentId):'知识树根目录'}。\n收到后显示预览，保存后创建。`,null,cancel,'取消操作 '+op.id);return;}
    const field=op.kind==='title'?'title':'body_md',name=field==='title'?'标题':'正文';
    this.done(row,`目标：${n.title}\n${field==='title'?'请回复新的标题（最多 120 字）。':'请回复编辑后的完整正文，可使用 Markdown。需要补充内容时，将补充写入完整正文后一并发送。'}\n收到后先显示预览，点击“保存修改”才会写入。30 分钟内有效。\n\n当前${name}：\n${short(n[field])||'（空）'}${String(n[field]||'').length>1200?'\n（这里只展示开头；请从笔记正文复制完整内容后编辑。）':''}`,n,cancel,'取消操作 '+op.id);
  }

  command(row,parsed){
    if(parsed.images.length)return false;
    const text=navigationText(parsed.text);
    if(text==='搜索笔记'){this.prompt(row,this.newOp(row,'search'));return true;}
    const action=/^(编辑|改标题|改正文|追加正文|归类|删除)(?:[：:\s]+(\S+))?$/.exec(text);
    if(action){
      const n=this.target(row,action[2]),kind=action[1];
      if(kind==='编辑'){
        if(!n.is_folder)this.b.focusNote(row,n);
        this.done(row,`${n.is_folder?'管理分类':'编辑笔记'}：${n.title}\n位置：${this.location(n.id)}\n${n.is_folder?'选择分类操作。':'选择要编辑的内容。正文支持 Markdown，保存前会显示预览。'}`,n,[buttonGroup(n.is_folder?'分类操作':'编辑内容',n.is_folder?[['修改名称','改标题 '+n.id],['移动分类','归类 '+n.id],['删除空分类','删除 '+n.id,'danger']]:[['编辑正文','改正文 '+n.id],['修改标题','改标题 '+n.id]]),buttonGroup('导航',[[n.is_folder?'返回分类':'返回笔记',this.back(n)],homeLink])]);return true;
      }
      if(kind==='归类'){const op=this.newOp(row,'move',n.id,{parentId:this.parent(n.id),status:n.status},{},'choice');this.destinations(row,op);return true;}
      if(kind==='删除'){this.remove(row,n);return true;}
      if(n.is_folder&&kind!=='改标题')fail('分类可以修改名称；请打开具体笔记再编辑正文。');
      // Legacy append buttons now enter the same full-body editor.
      const field=kind==='改标题'?'title':'body_md',op=this.newOp(row,kind==='改标题'?'title':'body',n.id,{value:n[field]});
      this.prompt(row,op);return true;
    }
    const create=/^新增笔记(?:[：:\s]+(\S+))?$/.exec(text);
    if(create){const parentId=create[1]&&create[1]!=='_root'?this.live(create[1]).id:null,op=this.newOp(row,'create',null,{parentId,back:create[1]?'新增菜单 '+create[1]:'帮助'});this.prompt(row,op);return true;}
    const folder=/^新建分类(?:[：:\s]+([A-Za-z0-9_:-]+))?(?: ([a-f0-9]{64}))?$/.exec(text);
    if(folder){const parentId=folder[1]&&folder[1]!=='_root'?this.live(folder[1]).id:null;if(folder[2]){const move=this.op(row,folder[2]);if(move.kind!=='move'||move.status!=='choice')fail('原归类操作已结束，请重新选择。');}const op=this.newOp(row,'folder',null,{parentId,returnMoveId:folder[2]||null,back:'新增菜单 '+(folder[1]||'_root')});this.prompt(row,op);return true;}
    const save=/^保存操作 ([a-f0-9]{64})$/.exec(text);
    if(save){this.save(row,this.op(row,save[1]));return true;}
    const retry=/^重填操作 ([a-f0-9]{64})$/.exec(text);
    if(retry){const op=this.op(row,retry[1]);if(op.status!=='preview')fail('这个预览已结束，请重新打开编辑。');this.db.prepare("UPDATE feishu_operations SET status='cancelled' WHERE app_id=? AND chat_id=? AND open_id=? AND status='input'").run(...this.owned(row));this.db.prepare("UPDATE feishu_operations SET status='input',payload_json='{}',kind=CASE WHEN kind='append' THEN 'body' ELSE kind END WHERE id=?").run(op.id);this.prompt(row,this.op(row,op.id));return true;}
    const cancel=/^取消操作 ([a-f0-9]{64})$/.exec(text);
    if(cancel||text==='取消'){
      const op=cancel?this.op(row,cancel[1]):this.currentOp(row);
      if(op&&['input','preview','choice'].includes(op.status))this.db.prepare("UPDATE feishu_operations SET status='cancelled' WHERE id=?").run(op.id);
      if(op){const base=JSON.parse(op.base_json);if(base.returnMoveId){this.destinations(row,this.op(row,base.returnMoveId),base.parentId);return true;}if(op.kind==='search'){this.b.command(row,{text:'浏览笔记',images:[]});return true;}if(op.node_id){const n=this.live(op.node_id);this.command(row,{text:'编辑 '+n.id,images:[]});return true;}if(base.back){this.b.command(row,{text:base.back,images:[]});return true;}}
      this.done(row,op?'已取消，内容没有修改。':'当前没有等待输入的操作。');return true;
    }
    const browse=/^分类浏览 ([a-f0-9]{64}) ([A-Za-z0-9_:-]+) (\d+)$/.exec(text);
    if(browse){const op=this.op(row,browse[1]);this.destinations(row,op,browse[2]==='_root'?null:browse[2],Number(browse[3]));return true;}
    const move=/^分类提交 ([a-f0-9]{64}) ([A-Za-z0-9_:-]+)$/.exec(text);
    if(move){this.move(row,this.op(row,move[1]),move[2]==='_inbox'?null:move[2]);return true;}
    if(/^回收站(?: \d+)?$/.test(text)){this.trash(row,Number(text.split(' ')[1]||1)-1);return true;}
    const restore=/^恢复操作 ([a-f0-9]{64})$/.exec(text);
    if(restore){this.restore(row,this.op(row,restore[1]));return true;}
    if(text==='撤销删除'){
      const op=this.db.prepare("SELECT * FROM feishu_operations WHERE app_id=? AND chat_id=? AND open_id=? AND kind='restore' AND status='choice' AND expires_at>? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(...this.owned(row),this.b.now());
      if(!op)fail('没有可撤销的删除，请打开回收站选择恢复。');this.restore(row,op);return true;
    }
    return false;
  }

  input(row,parsed){
    const op=this.awaiting(row);
    if(!op){const expired=this.db.prepare("SELECT id FROM feishu_operations WHERE app_id=? AND chat_id=? AND open_id=? AND status='input' AND expires_at<=? LIMIT 1").get(...this.owned(row),this.b.now());if(expired){this.db.prepare("UPDATE feishu_operations SET status='expired' WHERE id=?").run(expired.id);return {notice:'上次等待输入的操作已过期，这条内容已单独保存为新笔记。'};}return null;}
    if(op.kind==='search'&&!parsed.images.length){const query=parsed.text.trim();if(!query)fail('请输入搜索关键词，或取消。');this.db.prepare("UPDATE feishu_operations SET status='done' WHERE id=?").run(op.id);this.b.showList(row,'search',0,query);return {handled:true};}
    if(op.kind==='create'){const base=JSON.parse(op.base_json);if(base.parentId)this.live(base.parentId);return {create:op,parentId:base.parentId};}
    if(parsed.images.length){this.cancelInput(op.id);return {notice:'图片已作为新笔记收录，刚才等待的文字编辑已取消。'};}
    const parentId=JSON.parse(row.envelope).parent_id;
    if(parentId){const linked=this.db.prepare('SELECT node_id FROM feishu_sent_notes WHERE app_id=? AND chat_id=? AND message_id=?').get(this.b.config.appId,row.chat_id,parentId)||this.db.prepare('SELECT node_id FROM feishu_messages WHERE app_id=? AND chat_id=? AND open_id=? AND message_id=?').get(...this.owned(row),parentId);if(linked?.node_id&&op.node_id&&linked.node_id!==op.node_id)return null;}
    const text=op.kind==='title'||op.kind==='folder'?parsed.text.trim():parsed.text;
    if(!text.trim())fail('内容不能为空，请重新输入或取消。');
    if((op.kind==='title'||op.kind==='folder')&&Array.from(text).length>120)fail('名称最多 120 字，请缩短后重新发送。');
    if(text.length>200000)fail('正文最多 200,000 字符，请缩短后重新发送。');
    if(op.node_id)this.live(op.node_id);
    this.db.prepare("UPDATE feishu_operations SET payload_json=?,status='preview' WHERE id=?").run(JSON.stringify({text}),op.id);
    const n=op.node_id?this.live(op.node_id):null,base=JSON.parse(op.base_json);
    this.done(row,`${op.kind==='folder'?'新建分类':n.title+' · '+({title:'修改标题',body:'编辑正文',append:'编辑正文'}[op.kind])}\n${op.kind==='folder'?'上级：'+(base.parentId?this.location(base.parentId):'根目录'):'目标已固定为上述笔记'}\n\n预览：\n${short(text,1800)}${text.length>1800?'\n（预览仅显示前段，保存完整输入）':''}\n\n点击“保存修改”写入，或重新输入。`,n,[['保存修改','保存操作 '+op.id,'primary'],['重新输入','重填操作 '+op.id],['取消','取消操作 '+op.id]],'取消操作 '+op.id);
    return {handled:true};
  }
  save(row,op){
    if(op.status==='done'){this.done(row,'这次修改已保存，不会重复写入。',op.node_id?this.live(op.node_id):null);return;}
    if(op.status!=='preview')fail('这个预览已取消或尚未输入，请重新开始编辑。');
    const {text}=JSON.parse(op.payload_json),base=JSON.parse(op.base_json);let n;
    if(op.kind==='folder'){
      if(base.parentId)this.live(base.parentId);
      const existing=this.db.prepare("SELECT n.id FROM nodes n WHERE n.title=? AND n.is_folder=1 AND n.deleted_at IS NULL AND n.status<>'archived' AND COALESCE((SELECT e.dst_id FROM edges e WHERE e.src_id=n.id AND e.rel='part_of' AND e.status='active' AND e.deleted_at IS NULL LIMIT 1),'')=?").get(text,base.parentId||'');
      if(existing)fail('这个位置已有同名分类，请改用已有分类。');
      const events=this.store.apply({type:'node.create',title:text,isFolder:true,status:'active',level:base.parentId?1:2,parentId:base.parentId,allowDuplicate:true,actor:'user'});n=this.live(events[0].target_id);
      this.db.prepare('UPDATE feishu_operations SET node_id=? WHERE id=?').run(n.id,op.id);
    }else{
      n=this.live(op.node_id);const field=op.kind==='title'?'title':'body_md';
      if(n[field]!==base.value)fail('这条笔记已被其他编辑或后台处理更新。本次没有覆盖它，请重新打开后编辑。');
      const value=op.kind==='append'?[n.body_md,text].filter(Boolean).join('\n\n'):text;
      this.store.apply({type:'node.update',id:n.id,[field]:value,actor:'user'});n=this.live(n.id);
    }
    this.db.prepare("UPDATE feishu_operations SET status='done' WHERE id=?").run(op.id);
    if(op.kind==='folder'&&base.returnMoveId){const move=this.op(row,base.returnMoveId);if(move.status==='choice'){this.destinations(row,move,n.id,0,'已创建分类：'+n.title+'。\n');return;}}
    this.done(row,op.kind==='folder'?`已创建分类：${n.title}。`:`已保存“${n.title}”的修改，原始材料保留。`,n);
  }
  location(id){const parts=[],seen=new Set();while(id&&!seen.has(id)&&parts.length<24){seen.add(id);const n=this.db.prepare('SELECT title FROM nodes WHERE id=? AND deleted_at IS NULL').get(id);if(!n)break;parts.unshift(n.title);id=this.parent(id);}return parts.join(' / ')||'未归类';}
  descendants(id){const set=this.store.view().descendantsOf(id);set.add(id);return set;}
  container(n){return !!n.is_folder||!!this.db.prepare("SELECT 1 FROM edges e JOIN nodes c ON c.id=e.src_id WHERE e.dst_id=? AND e.rel='part_of' AND e.status='active' AND e.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status<>'archived' LIMIT 1").get(n.id);}
  destinations(row,op,parentId=null,page=0,prefix=''){
    if(op.kind!=='move'||op.status!=='choice')fail('这次归类已完成或已取消，请重新选择笔记。');
    const n=this.live(op.node_id),blocked=this.descendants(n.id);if(parentId){this.live(parentId);if(blocked.has(parentId))fail('不能归到自身或下级节点中。');}
    const all=(parentId?this.db.prepare("SELECT n.* FROM edges e JOIN nodes n ON n.id=e.src_id WHERE e.dst_id=? AND e.rel='part_of' AND e.status='active' AND e.deleted_at IS NULL AND n.deleted_at IS NULL AND n.status<>'archived' ORDER BY n.is_folder DESC,n.title,n.id").all(parentId):listTrees(this.db).trees).filter(v=>!blocked.has(v.id));
    const pages=Math.max(1,Math.ceil(all.length/8));page=Math.max(0,Math.min(pages-1,page));const items=all.slice(page*8,page*8+8),here=parentId||'_root';
    const destinations=items.map(v=>['进入 '+v.title,`分类浏览 ${op.id} ${v.id} 0`]),pagination=[],actions=[],navigation=[];
    if(parentId)actions.push(['放到这里',`分类提交 ${op.id} ${parentId}`,'primary']);
    if(page>0)pagination.push(['上一页',`分类浏览 ${op.id} ${here} ${page-1}`]);if(page<pages-1)pagination.push(['下一页',`分类浏览 ${op.id} ${here} ${page+1}`]);
    if(parentId)navigation.push(['上一级',`分类浏览 ${op.id} ${this.parent(parentId)||'_root'} 0`]);
    actions.push(['新建子分类',`新建分类 ${here} ${op.id}`],[this.container(n)?'移到知识树根目录':'移到未归类',`分类提交 ${op.id} _inbox`]);
    navigation.push(['取消归类','取消操作 '+op.id]);
    this.b.finish(row,`${prefix}归类笔记：${n.title}\n当前位置：${this.parent(n.id)?this.location(this.parent(n.id)):'未归类 / 根目录'}\n目标位置：${parentId?this.location(parentId):'知识树根目录'}\n\n${items.map((v,i)=>`${i+1}. ${v.title}`).join('\n')||'这里没有下级分类，可以放到当前位置或新建分类。'}\n\n第 ${page+1}/${pages} 页。进入目标位置后，点击“放到这里”。`,n.id,[buttonGroup('进入目标分类',destinations,1),buttonGroup('翻页',pagination),buttonGroup('位置操作',actions),buttonGroup('导航',navigation)],'选择归类位置',parentId?`分类浏览 ${op.id} ${this.parent(parentId)||'_root'} 0`:'取消操作 '+op.id);
  }
  move(row,op,parentId){
    if(op.kind!=='move')fail('操作类型无效。');
    if(op.status==='done'){this.done(row,'这次归类已经完成，不会重复移动。',this.live(op.node_id));return;}
    if(op.status!=='choice')fail('这次归类已取消，请重新操作。');
    const n=this.live(op.node_id),base=JSON.parse(op.base_json);
    if(this.parent(n.id)!==base.parentId||n.status!==base.status)fail('笔记位置已改变，本次没有覆盖新的归类，请重新选择。');
    if(parentId)this.live(parentId);
    this.store.apply({type:'node.move',id:n.id,parentId,actor:'user'});
    const rootContainer=!parentId&&this.container(n);
    this.store.apply({type:'node.update',id:n.id,status:parentId||rootContainer?'active':'inbox',actor:'user'});
    this.db.prepare("UPDATE feishu_operations SET status='done' WHERE id=?").run(op.id);
    this.done(row,`已将“${n.title}”移到${parentId?'：'+this.location(parentId):rootContainer?'知识树根目录':'未归类'}。`,this.live(n.id));
  }
  deletionVersion(id){return this.db.prepare("SELECT id FROM events WHERE target_id=? AND kind='node.deleted' ORDER BY seq DESC LIMIT 1").get(id)?.id||null;}
  remove(row,n){
    const kids=this.db.prepare("SELECT count(*) c FROM edges e JOIN nodes n ON n.id=e.src_id WHERE e.dst_id=? AND e.rel='part_of' AND e.status='active' AND e.deleted_at IS NULL AND n.deleted_at IS NULL").get(n.id).c;
    if(kids)fail(`“${n.title}”还有 ${kids} 个下级节点，请先移动下级内容后再删除。`);
    this.store.apply({type:'node.delete',id:n.id,actor:'user'});
    const op=this.newOp(row,'restore',n.id,{deletionVersion:this.deletionVersion(n.id)},{},'choice');
    this.done(row,`已将“${n.title}”移入回收站。原图、配文和历史记录保留。`,null,[['撤销删除','恢复操作 '+op.id],['打开回收站','回收站']]);
  }
  trash(row,page=0){
    const total=this.db.prepare('SELECT count(*) c FROM nodes WHERE deleted_at IS NOT NULL AND id NOT IN (SELECT from_id FROM node_redirects)').get().c,pages=Math.max(1,Math.ceil(total/8));page=Math.max(0,Math.min(pages-1,page));
    const nodes=this.db.prepare('SELECT * FROM nodes WHERE deleted_at IS NOT NULL AND id NOT IN (SELECT from_id FROM node_redirects) ORDER BY deleted_at DESC,id DESC LIMIT 8 OFFSET ?').all(page*8),buttons=[];
    for(const n of nodes){const op=this.newOp(row,'restore',n.id,{deletionVersion:this.deletionVersion(n.id)},{},'choice');buttons.push(['恢复 '+n.title,'恢复操作 '+op.id]);}
    if(page>0)buttons.push(['上一页','回收站 '+page]);if(page<pages-1)buttons.push(['下一页','回收站 '+(page+2)]);
    this.b.finish(row,`回收站\n\n${nodes.map((n,i)=>`${i+1}. ${n.title}`).join('\n')||'回收站为空。'}\n\n第 ${page+1}/${pages} 页。点击对应按钮即可恢复。`,null,[buttonGroup('恢复笔记',buttons,1),buttonGroup('导航',[['返回更多功能','更多功能'],homeLink])],'回收站','更多功能');
  }
  restore(row,op){
    if(op.kind!=='restore')fail('操作类型无效。');
    if(op.status==='done'){this.done(row,'这次恢复已完成，不会重复操作。');return;}
    if(op.status!=='choice')fail('这个恢复操作已取消，请重新打开回收站。');
    const n=this.db.prepare('SELECT * FROM nodes WHERE id=?').get(op.node_id);if(!n)fail('这条笔记已不存在。');
    if(!n.deleted_at){this.done(row,'这条笔记已恢复。',this.live(n.id));return;}
    if(this.deletionVersion(n.id)!==JSON.parse(op.base_json).deletionVersion)fail('笔记后来被再次删除，请从回收站使用最新的恢复入口。');
    if(this.db.prepare('SELECT 1 FROM node_redirects WHERE from_id=?').get(n.id))fail('合并过的笔记不能从这里恢复。');
    this.store.apply({type:'node.restore',id:n.id,actor:'user'});
    const parentId=this.parent(n.id),parent=parentId?this.db.prepare("SELECT id FROM nodes WHERE id=? AND deleted_at IS NULL AND status<>'archived'").get(parentId):null;
    if(parentId&&!parent){this.store.apply({type:'node.move',id:n.id,parentId:null,actor:'user'});this.store.apply({type:'node.update',id:n.id,status:'inbox',actor:'user'});}
    else if(n.status==='archived')this.store.apply({type:'node.update',id:n.id,status:parent?'active':'inbox',actor:'user'});
    this.db.prepare("UPDATE feishu_operations SET status='done' WHERE id=?").run(op.id);
    this.done(row,`已恢复“${n.title}”。${parentId&&!parent?'原分类已不可用，已放入未归类。':''}`,this.live(n.id));
  }
}
