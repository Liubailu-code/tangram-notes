import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';

function trustedCloud(value) {
  const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||!/(^|\.)(aliyuncs\.com|aliyun\.com)$/.test(u.hostname))throw new Error('转写服务返回了不受信任的文件地址');return u.href;
}
async function jsonResponse(response) {if(!response.ok){await response.body?.cancel();throw new Error('语音服务返回 '+response.status+'，请检查地域、密钥与额度');}return response.json();}
export class AliyunAsr {
  constructor({baseUrl,apiKey,model='paraformer-v2',fetchImpl=fetch}) {
    this.baseUrl=baseUrl.replace(/\/$/,'');this.apiKey=apiKey;this.model=model;this.fetch=fetchImpl;
    trustedCloud(this.baseUrl);
  }
  headers(){return {authorization:'Bearer '+this.apiKey,'content-type':'application/json'};}
  async submit(path) {
    const upload=new URL(this.baseUrl+'/uploads');upload.searchParams.set('action','getPolicy');upload.searchParams.set('model',this.model);
    const policy=(await jsonResponse(await this.fetch(upload,{headers:this.headers(),signal:AbortSignal.timeout(30000),redirect:'error'}))).data;
    const key=policy.upload_dir+'/'+basename(path),form=new FormData();
    for(const [name,value] of Object.entries({OSSAccessKeyId:policy.oss_access_key_id,Signature:policy.signature,policy:policy.policy,'x-oss-object-acl':policy.x_oss_object_acl,'x-oss-forbid-overwrite':policy.x_oss_forbid_overwrite,key,success_action_status:'200'}))form.append(name,value);
    form.append('file',await openAsBlob(path),basename(path));
    const uploaded=await this.fetch(trustedCloud(policy.upload_host),{method:'POST',body:form,signal:AbortSignal.timeout(120000),redirect:'error'});
    if(!uploaded.ok){await uploaded.body?.cancel();throw new Error('临时音轨上传失败，原始链接与材料已保留');}await uploaded.body?.cancel();
    const result=await jsonResponse(await this.fetch(this.baseUrl+'/services/audio/asr/transcription',{method:'POST',headers:{...this.headers(),'X-DashScope-Async':'enable','X-DashScope-OssResourceResolve':'enable'},body:JSON.stringify({model:this.model,input:{file_urls:['oss://'+key]},parameters:{channel_id:[0],language_hints:['zh','en'],timestamp_alignment_enabled:true}}),signal:AbortSignal.timeout(30000),redirect:'error'}));
    if(!result.output?.task_id)throw new Error('语音服务未返回任务标识');return result.output.task_id;
  }
  async poll(taskId) {
    if(!/^[a-zA-Z0-9_-]+$/.test(taskId))throw new Error('转写任务标识无效');
    const result=await jsonResponse(await this.fetch(this.baseUrl+'/tasks/'+taskId,{headers:this.headers(),signal:AbortSignal.timeout(30000),redirect:'error'}));
    const status=result.output?.task_status;
    if(['PENDING','RUNNING'].includes(status))return {pending:true};
    if(status!=='SUCCEEDED')throw new Error('音轨转写未成功，原始材料已保留');
    const file=result.output.results?.find(r=>r.subtask_status==='SUCCEEDED'&&r.transcription_url);
    if(!file)throw new Error('语音子任务未成功，暂未生成笔记');
    const data=await jsonResponse(await this.fetch(trustedCloud(file.transcription_url),{signal:AbortSignal.timeout(30000),redirect:'error'}));
    const cues=(data.transcripts||[]).flatMap(t=>(t.sentences||[]).map(s=>({start:Number(s.begin_time)/1000,end:Number(s.end_time)/1000,text:String(s.text||'')}))).filter(c=>c.text.trim()&&Number.isFinite(c.start)&&c.end>=c.start);
    if(!cues.length)throw new Error('语音结果没有可定位的转写片段');return {cues};
  }
}
