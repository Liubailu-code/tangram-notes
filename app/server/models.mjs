import { readFileSync, writeFileSync, existsSync, renameSync, openSync, fsyncSync, closeSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { contentHash } from './lib/ids.mjs';
import { DomainError } from './lib/domain.mjs';
import { localFallback } from './llm.mjs';

const TASKS = ['extract','relate','summarize','ocr'];
const LIMITS = {extract:1600,relate:900,summarize:3200,ocr:1600,probe:16};
const blank = () => ({version:2, profiles:[], defaults:{capture:'local',summarize:'local'}});
const localHost = u => ['localhost','127.0.0.1','[::1]'].includes(u.hostname);

export class ModelGateway {
  constructor({configPath,db}) { this.configPath=configPath; this.db=db; this.config=this._load(); }
  _load() {
    if (!this.configPath || !existsSync(this.configPath)) return blank();
    let raw;
    try { raw=JSON.parse(readFileSync(this.configPath,'utf8')); } catch { throw new Error('模型配置文件无法读取，请检查 gateway.json；原文件已保留'); }
    if (raw.version===2) return {version:2,profiles:raw.profiles||[],defaults:{capture:raw.defaults?.capture??'local',summarize:raw.defaults?.summarize??'local'}};
    const next=blank();
    if (raw.apiKey) {
      for (const task of ['extract','summarize']) {
        const model=raw.routes?.[task]?.model || raw.routes?.summarize?.model || 'gpt-4o-mini';
        let p=next.profiles.find(p=>p.model===model);
        if (!p) { p={id:randomUUID(),name:'原有配置 · '+model,protocol:'openai-compatible',baseUrl:raw.baseUrl||'https://api.openai.com/v1',model,apiKey:raw.apiKey,jsonMode:true,vision:false};next.profiles.push(p); }
        next.defaults[task==='extract'?'capture':task]=p.id;
      }
    }
    return next;
  }
  _persist(next) {
    if (this.configPath) {
      mkdirSync(dirname(this.configPath),{recursive:true});
      const tmp=this.configPath+'.'+randomUUID()+'.tmp';
      writeFileSync(tmp,JSON.stringify(next,null,2),{encoding:'utf8',mode:0o600});
      const fd=openSync(tmp,'r+'); try {fsyncSync(fd);} finally {closeSync(fd);}
      renameSync(tmp,this.configPath);
    }
    this.config=next; return this.view();
  }
  view() { return {profiles:this.config.profiles.map(({apiKey,...p})=>({...p,hasKey:!!apiKey,keyHint:apiKey?'••••'+apiKey.slice(-4):null})),defaults:this.config.defaults}; }
  saveProfile(input) {
    const old=this.config.profiles.find(p=>p.id===input.id);
    if (input.id && !old) throw new DomainError('invalid','模型配置不存在');
    const name=String(input.name||'').trim(), model=String(input.model||'').trim();
    if (!name || name.length>80 || !model || model.length>160) throw new DomainError('invalid','请填写配置名称和模型 ID');
    const protocol=input.protocol || 'openai-compatible';
    if (!['openai-compatible','anthropic'].includes(protocol)) throw new DomainError('invalid','不支持的接口协议');
    let url;
    try {url=new URL(String(input.baseUrl||'').trim().replace(/\/(chat\/completions|messages)\/?$/,''));} catch {throw new DomainError('invalid','请填写有效的 API 地址');}
    if (url.username || url.password || url.search || url.hash || !['https:','http:'].includes(url.protocol) || (url.protocol==='http:' && !localHost(url))) throw new DomainError('invalid','远程 API 使用 HTTPS；本地服务可以使用 HTTP，地址中不要包含密钥');
    const baseUrl=url.href.replace(/\/$/,'');
    const apiKey=String(input.apiKey||'').trim() || (input.clearKey ? '' : old?.apiKey||'');
    if (old?.apiKey && !input.apiKey && !input.clearKey && (old.baseUrl!==baseUrl || old.protocol!==protocol)) throw new DomainError('invalid','API 地址或协议变化后，请重新输入密钥，或明确清除密钥');
    if (apiKey.length>4096 || /[\r\n]/.test(apiKey)) throw new DomainError('invalid','密钥格式不正确');
    if (!apiKey && !localHost(url)) throw new DomainError('invalid','远程模型需要 API Key');
    const p={id:old?.id||randomUUID(),name,model,baseUrl,protocol,apiKey,vision:input.vision===true,jsonMode:input.jsonMode!==false,tokenField:input.tokenField==='max_completion_tokens'?'max_completion_tokens':'max_tokens'};
    this._persist({...this.config,profiles:[...this.config.profiles.filter(x=>x.id!==p.id),p]});
    return this.view().profiles.find(x=>x.id===p.id);
  }
  saveDefaults(input) {
    const defaults={...this.config.defaults};
    for (const task of ['capture','summarize']) if(input[task]!=null) {this.resolve(task,input[task]);defaults[task]=input[task];}
    return this._persist({...this.config,defaults});
  }
  deleteProfile(id) {
    const defaults=Object.fromEntries(Object.entries(this.config.defaults).map(([k,v])=>[k,v===id?'local':v]));
    return this._persist({...this.config,defaults,profiles:this.config.profiles.filter(p=>p.id!==id)});
  }
  resolve(task,id) {
    const profileId=id ?? this.config.defaults[['extract','relate','ocr','capture'].includes(task)?'capture':task] ?? 'local';
    if (profileId==='local') return {id:'local',name:'本地整理',model:'local',protocol:'local'};
    const p=this.config.profiles.find(p=>p.id===profileId);
    if (!p) throw new DomainError('invalid','所选模型配置不存在，请重新选择');
    return {...p};
  }
  get configured() {return this.config.profiles.length>0;}
  status() {return {configured:this.configured,mode:this.configured?'configured':'local-only',keyHint:null,routes:Object.fromEntries(TASKS.map(task=>{const p=this.resolve(task);return [task,{profileId:p.id,provider:p.protocol,model:p.model}];}))};}
  redact(message) {
    let s=String(message);
    for(const p of this.config.profiles) if(p.apiKey) s=s.split(p.apiKey).join('[已隐藏]');
    return s.replace(/Bearer\s+\S+/gi,'Bearer [已隐藏]').slice(0,350);
  }
  async test(id) {const r=await this.run({task:'probe',profileId:id,input:'Reply with OK only.'});return {ok:true,model:r.model,via:r.via};}
  async run(req) {
    if (![...TASKS,'probe'].includes(req.task)) throw new DomainError('invalid','不支持的模型任务');
    const p=this.resolve(req.task,req.profileId);
    if (p.id==='local') return {data:localFallback(req.task,req),via:'local',model:'local',profileId:'local',usage:{in:0,out:0}};
    let result;
    for(let attempt=0;attempt<2;attempt++) {
      await req.beforeRequest?.();
      try {result=await this._call(p,req);break;} catch(e) {
        if (attempt===0 && (e.retryable || e.name==='TypeError')) {await new Promise(r=>setTimeout(r,500));continue;}
        throw new Error(this.redact(e.name==='TimeoutError'?'模型请求超时，请重试':e.message));
      }
    }
    const {text,usage}=result;
    let data=text;
    if(req.schema) {
      const candidate=text.trim().replace(/^\x60\x60\x60(?:json)?\s*/,'').replace(/\x60\x60\x60\s*$/,'');
      try {data=JSON.parse(candidate);} catch {throw new Error('模型返回格式不正确，原始笔记已保留；请重试或换一个模型');}
      for(const key of req.schema.required||[]) if(data?.[key]==null) throw new Error('模型缺少必需字段：'+key);
    }
    try {this.db?.prepare('INSERT INTO usage_events (id,ts,provider,model,task,in_tokens,out_tokens,cost_micros,request_hash) VALUES (?,?,?,?,?,?,?,?,?)').run(randomUUID(),Date.now(),p.protocol,p.model,req.task,usage.in,usage.out,0,contentHash(String(req.input||'')).slice(0,16));} catch {}
    return {data,usage,via:'remote',model:p.model,profileId:p.id};
  }
  async _call(p,req) {
    const system=String(req.system||'')+(req.schema?'\nReturn only a JSON object matching this schema: '+JSON.stringify(req.schema):'');
    const messages=[];
    let content=String(req.input||'');
    if(p.vision && req.images?.length) content=p.protocol==='anthropic'
      ? [{type:'text',text:content},...req.images.map(im=>({type:'image',source:{type:'base64',media_type:im.mime,data:im.base64}}))]
      : [{type:'text',text:content},...req.images.map(im=>({type:'image_url',image_url:{url:'data:'+im.mime+';base64,'+im.base64}}))];
    messages.push({role:'user',content});
    const payload={model:p.model,messages};
    const maxTokens=Math.max(16,Math.min(16000,Number(req.maxTokens)||LIMITS[req.task]||1600));
    const headers={'content-type':'application/json'};
    let suffix;
    if(p.protocol==='anthropic') {suffix='/messages';headers['x-api-key']=p.apiKey;headers['anthropic-version']='2023-06-01';payload.max_tokens=maxTokens;if(system)payload.system=system;}
    else {suffix='/chat/completions';if(p.apiKey)headers.authorization='Bearer '+p.apiKey;if(system)messages.unshift({role:'system',content:system});payload[p.tokenField||'max_tokens']=maxTokens;if(req.schema && p.jsonMode)payload.response_format={type:'json_object'};if(/qwen/i.test(p.model))payload.enable_thinking=false;}
    const res=await fetch(p.baseUrl+suffix,{method:'POST',headers,body:JSON.stringify(payload),signal:AbortSignal.timeout(Math.max(5000,Math.min(180000,Number(req.timeoutMs)||45000))),redirect:'error'});
    if(!res.ok) {const error=new Error('模型服务返回 '+res.status+'，请检查 API 地址、模型 ID、密钥或额度');error.retryable=res.status===429||res.status>=500;await res.body?.cancel();throw error;}
    const j=await res.json();
    if(j.choices?.[0]?.finish_reason==='length' || j.stop_reason==='max_tokens')throw new Error('模型输出达到长度上限，未保存截断笔记；请缩小单章材料或增加输出预算');
    const text=p.protocol==='anthropic'?(j.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n'):j.choices?.[0]?.message?.content;
    if(typeof text!=='string'||!text.trim()) throw new Error('模型没有返回文字内容');
    return {text,usage:{in:j.usage?.input_tokens??j.usage?.prompt_tokens??0,out:j.usage?.output_tokens??j.usage?.completion_tokens??0}};
  }
}
