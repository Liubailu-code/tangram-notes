import React, {createContext,useContext,useState} from 'react';
import {api,type ModelConfig,type ModelProfile} from './api';
import {Modal,errMsg} from './ui';

export const localModels:ModelConfig={profiles:[],defaults:{capture:'local',summarize:'local'}};
export const ModelsContext=createContext<{config:ModelConfig;open:()=>void}>({config:localModels,open:()=>{}});
export const useModels=()=>useContext(ModelsContext);
export function ModelPicker({task,value,onChange,label}:{task:'capture'|'summarize';value:string;onChange:(id:string)=>void;label?:string}) {
  const {config}=useModels();
  const def=config.profiles.find(p=>p.id===config.defaults[task]);
  return <label className="model-picker"><span>{label||'模型'}</span><select aria-label={label||'模型'} value={value} onChange={e=>onChange(e.target.value)}>
    <option value="">默认 · {def?.name||'本地'}</option><option value="local">本地整理</option>
    {config.profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
  </select></label>;
}

const presets={custom:{protocol:'openai-compatible',baseUrl:'https://api.openai.com/v1',tokenField:'max_tokens'},openai:{protocol:'openai-compatible',baseUrl:'https://api.openai.com/v1',tokenField:'max_completion_tokens'},ollama:{protocol:'openai-compatible',baseUrl:'http://localhost:11434/v1',tokenField:'max_tokens'},anthropic:{protocol:'anthropic',baseUrl:'https://api.anthropic.com/v1',tokenField:'max_tokens'}};
const empty=()=>({id:undefined as string|undefined,name:'',model:'',protocol:'openai-compatible',baseUrl:'https://api.openai.com/v1',apiKey:'',hasKey:false,clearKey:false,vision:false,jsonMode:true,tokenField:'max_tokens'});
export function ModelSettings({config,onConfig,onClose}:{config:ModelConfig;onConfig:(c:ModelConfig)=>void;onClose:()=>void}) {
  const [form,setForm]=useState<any>(empty), [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  const change=(key:string,value:any)=>setForm((f:any)=>({...f,[key]:value}));
  const select=(p:ModelProfile)=>{setForm({...p,apiKey:'',clearKey:false});setMessage('');setError('');};
  const save=async(test=false)=>{
    setBusy(true);setError('');setMessage('');
    try {const p=await api.saveModel(form);const next=await api.models();onConfig(next);select(p);if(test){const r=await api.testModel(p.id);setMessage('连接成功 · '+r.model);}else setMessage('模型已保存，可以在下方设为默认，或在收录区单独选择。');}
    catch(e){setError(errMsg(e));}finally{setBusy(false);}
  };
  return <Modal title="AI 模型与 API" width={760} onClose={onClose} footer={<button className="ghost" onClick={onClose}>完成</button>}>
    <p className="settings-intro">添加自己的模型，为收录整理和笔记总结分别选择。原始笔记先保存在本机，模型失败不影响原文。</p>
    <div className="model-settings-grid">
      <div className="model-profile-list"><button className="ghost" onClick={()=>{setForm(empty());setError('');setMessage('');}}>＋ 添加模型</button>
        {config.profiles.map(p=><button className={form.id===p.id?'selected':''} key={p.id} onClick={()=>select(p)}><strong>{p.name}</strong><span>{p.model}</span></button>)}
        {!config.profiles.length&&<p>还没有添加模型。也可以继续使用本地整理。</p>}
      </div>
      <form className="model-profile-form" onSubmit={e=>{e.preventDefault();save();}}>
        <label>配置名称<input aria-label="配置名称" required maxLength={80} value={form.name} placeholder="例如：日常收录、长文总结" onChange={e=>change('name',e.target.value)}/></label>
        <label>服务类型<select aria-label="服务类型" defaultValue="custom" key={form.id||'new'} onChange={e=>setForm((f:any)=>({...f,...presets[e.target.value as keyof typeof presets]}))}><option value="custom">自定义 / OpenAI 兼容</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic / Claude</option><option value="ollama">Ollama 本地服务</option></select></label>
        <label>接口协议<select aria-label="接口协议" value={form.protocol} onChange={e=>change('protocol',e.target.value)}><option value="openai-compatible">Chat Completions 兼容接口</option><option value="anthropic">Anthropic Messages</option></select></label>
        <label>API 地址<input aria-label="API 地址" required type="url" value={form.baseUrl} onChange={e=>change('baseUrl',e.target.value)}/><small>填写基础地址，如 https://api.example.com/v1；不用填写请求路径。</small></label>
        <label>模型 ID<input aria-label="模型 ID" required value={form.model} onChange={e=>change('model',e.target.value)} placeholder="填写服务商提供的准确模型 ID"/></label>
        <label>API Key<input aria-label="API Key" type="password" autoComplete="new-password" value={form.apiKey} onChange={e=>change('apiKey',e.target.value)} placeholder={form.hasKey?'已保存 · 留空保留原密钥':'本地 Ollama 可留空'}/><small>保存在本机服务端配置文件，不写入浏览器存储或日志；接口不会返回完整密钥。</small></label>
        {form.hasKey&&<label className="checkrow"><input type="checkbox" checked={form.clearKey} onChange={e=>change('clearKey',e.target.checked)}/>清除已保存的密钥</label>}
        <details className="model-advanced"><summary>兼容选项</summary><label className="checkrow"><input type="checkbox" checked={form.vision} onChange={e=>change('vision',e.target.checked)}/>模型支持图片输入</label><label className="checkrow"><input type="checkbox" checked={form.jsonMode} onChange={e=>change('jsonMode',e.target.checked)}/>支持 JSON 输出模式</label><label>输出长度参数<select aria-label="输出长度参数" value={form.tokenField||'max_tokens'} onChange={e=>change('tokenField',e.target.value)}><option value="max_tokens">max_tokens（兼容服务）</option><option value="max_completion_tokens">max_completion_tokens（OpenAI）</option></select></label></details>
        <div className="model-form-actions"><button className="primary sm" disabled={busy} type="submit">保存配置</button><button className="ghost sm" disabled={busy} type="button" onClick={()=>save(true)}>{busy?'连接中…':'保存并测试连接'}</button>{form.id&&<button type="button" className="ghost sm danger" disabled={busy} onClick={async()=>{try{onConfig(await api.deleteModel(form.id));setForm(empty());setMessage('已移除配置，相关默认选择已切回本地。');}catch(e){setError(errMsg(e));}}}>移除配置</button>}</div>
        {error&&<p role="alert" className="settings-error">{error}</p>}{message&&<p role="status" className="settings-success">{message}</p>}
      </form>
    </div>
    <section className="model-defaults"><h3>默认使用的模型</h3>{(['capture','summarize'] as const).map(task=><label key={task}>{({capture:'收录整理',summarize:'笔记总结'})[task]}<select aria-label={'默认'+({capture:'收录整理',summarize:'笔记总结'})[task]} value={config.defaults[task]} onChange={async e=>{try{onConfig(await api.modelDefaults({[task]:e.target.value}));}catch(e){setError(errMsg(e));}}}><option value="local">本地整理</option>{config.profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>)}</section>
  </Modal>;
}
