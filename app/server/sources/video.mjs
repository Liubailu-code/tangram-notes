import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, statSync, statfsSync, lstatSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lookup } from 'node:dns/promises';

export class SourceError extends Error {constructor(code,message){super(message);this.code=code;}}
const sourceHosts=['bilibili.com','b23.tv','douyin.com','iesdouyin.com'];
const subtitleHosts=[...sourceHosts,'hdslb.com','bilivideo.com','biliapi.net','douyinvod.com','bytecdn.cn','ibytedtos.com'];
export const hostMatches=(host,allowed)=>allowed.some(base=>host===base||host.endsWith('.'+base));
export function videoLinks(text) {
  return [...new Set((String(text).match(/https?:\/\/[^\s<>"“”]+/g)||[]).map(url=>url.replace(/[，。；！、）)\]】]+$/g,'')).filter(url=>{try{return hostMatches(new URL(url).hostname,sourceHosts);}catch{return false;}}))];
}
function publicAddress(ip) {
  if(ip.includes(':'))return !/^::|^f[cd]|^fe[89ab]/i.test(ip)&&!ip.toLowerCase().includes('ffff:');
  const p=ip.split('.').map(Number);return p.length===4&&!([0,10,127].includes(p[0])||p[0]>=224||p[0]===169&&p[1]===254||p[0]===192&&p[1]===168||p[0]===172&&p[1]>=16&&p[1]<=31||p[0]===100&&p[1]>=64&&p[1]<=127||p[0]===198&&[18,19].includes(p[1]));
}
export async function validateSourceUrl(value,allowed=sourceHosts) {
  const u=new URL(value);
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.port||!hostMatches(u.hostname,allowed))throw new SourceError('invalid_url','链接不属于当前支持的视频平台');
  const addresses=await lookup(u.hostname,{all:true});
  if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw new SourceError('invalid_url','链接不能指向本机或内网地址');
  return u.href;
}
export async function resolveVideoUrl(value) {
  let current=value;
  for(let n=0;n<6;n++) {
    current=await validateSourceUrl(current);
    const res=await fetch(current,{method:'GET',redirect:'manual',headers:{'user-agent':'Mozilla/5.0'},signal:AbortSignal.timeout(15000)});
    await res.body?.cancel();
    if(res.status>=300&&res.status<400&&res.headers.get('location')){current=new URL(res.headers.get('location'),current).href;continue;}
    if(res.status>=400)throw new SourceError('source_access',`平台暂不允许读取此分享页（HTTP ${res.status}），访问链接已保存`);
    const u=new URL(current);u.hash='';return u.href;
  }
  throw new SourceError('redirect_limit','分享链接跳转次数过多');
}
export function runMediaTool(binary,args,{cwd,timeout=90000,maxOutput=8*1024*1024,maxDisk=330*1024*1024}={}) {
  return new Promise((resolveRun,reject)=>{
    const child=spawn(binary,args,{cwd,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);clearInterval(diskTimer);error?reject(error):resolveRun(value);};
    const stop=(code,message)=>{child.kill('SIGKILL');finish(new SourceError(code,message));};
    const timer=setTimeout(()=>stop('source_timeout','平台读取超时，链接已保存，可稍后重试'),timeout);
    const diskTimer=cwd?setInterval(()=>{try{const size=readdirSync(cwd).reduce((sum,name)=>{const s=statSync(join(cwd,name));return sum+(s.isFile()?s.size:0);},0);if(size>maxDisk)stop('media_limit','媒体缓存达到限制，已暂停下载');}catch{}},500):null;
    child.stdout.on('data',chunk=>{stdout+=chunk.toString('utf8');if(Buffer.byteLength(stdout)>maxOutput)stop('source_limit','平台元数据超过限制');});
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString('utf8')).slice(-4000);});
    child.on('error',()=>finish(new SourceError('tool_missing','视频处理工具尚未安装')));
    child.on('close',code=>{if(code===0)finish(null,stdout);else finish(new SourceError('source_access',/cookie|login|sign in|403|412|risk|captcha/i.test(stderr)?'平台暂不允许服务器读取此视频；链接已保存，可补充字幕或截图':'暂时无法取得视频材料；链接已保存，可补充字幕或截图'));});
  });
}
const timestamp=s=>{const p=s.replace(',','.').split(':').map(Number);return p.reduce((sum,n)=>sum*60+n,0);};
async function readLimited(response,maxBytes) {
  const reader=response.body.getReader(),chunks=[];let size=0;
  try {for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>maxBytes)throw new SourceError('source_limit','字幕文件超过大小限制');chunks.push(Buffer.from(value));}return Buffer.concat(chunks);}finally{await reader.cancel();}
}
export function parseTranscript(text,format='vtt') {
  if(format==='json') {
    const j=JSON.parse(text);
    if(Array.isArray(j.body))return j.body.map(s=>({start:Number(s.from),end:Number(s.to),text:String(s.content||'')})).filter(s=>s.text.trim()&&s.end>=s.start);
    if(Array.isArray(j.events))return j.events.map(s=>({start:Number(s.tStartMs||0)/1000,end:(Number(s.tStartMs||0)+Number(s.dDurationMs||0))/1000,text:(s.segs||[]).map(x=>x.utf8||'').join('')})).filter(s=>s.text.trim());
    throw new SourceError('invalid_subtitle','字幕格式暂不支持');
  }
  const lines=text.replace(/\r/g,'').split('\n'),cues=[];
  for(let i=0;i<lines.length;i++) {
    const m=lines[i].match(/((?:\d+:)?\d+:\d+[.,]\d+)\s*-->\s*((?:\d+:)?\d+:\d+[.,]\d+)/);if(!m)continue;
    const body=[];while(++i<lines.length&&lines[i].trim())body.push(lines[i]);
    const value=body.join(' ').replace(/<[^>]*>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&nbsp;/g,' ').trim();
    if(value&&cues.at(-1)?.text!==value)cues.push({start:timestamp(m[1]),end:timestamp(m[2]),text:value});
  }
  return cues;
}
export class VideoSource {
  constructor({rootDir,run=runMediaTool}){this.rootDir=rootDir;this.run=run;}
  directory(taskId) {
    if(!/^[a-zA-Z0-9_-]+$/.test(taskId))throw new SourceError('invalid_path','任务标识无效');
    const dir=resolve(this.rootDir,'media',taskId);mkdirSync(dir,{recursive:true});
    const fs=statfsSync(dir);if(fs.bavail*fs.bsize<8*1024**3)throw new SourceError('disk_limit','磁盘剩余空间不足，原始链接已保存');return dir;
  }
  async prepare(url,taskId,maxSeconds) {
    const canonical=await resolveVideoUrl(url),dir=this.directory(taskId);
    const stdout=await this.run('yt-dlp',['--ignore-config','--no-playlist','--playlist-items','1','--skip-download','--dump-single-json','--socket-timeout','15','--retries','1','--no-warnings','--',canonical],{cwd:dir});
    let meta;try{meta=JSON.parse(stdout);}catch{throw new SourceError('invalid_metadata','平台未返回可用的视频信息');}
    if(meta.entries){meta=meta.entries.find(Boolean);if(!meta)throw new SourceError('empty_playlist','合集没有可处理的视频');}
    const duration=Number(meta.duration)||0;
    if(!duration||duration>maxSeconds)throw new SourceError('video_duration',duration?'视频超过当前自动处理时长上限，链接已保存':'无法确认视频时长，已暂缓自动下载');
    const result={url:canonical,title:String(meta.title||'视频笔记').slice(0,120),duration,chapters:(meta.chapters||[]).map(c=>({title:String(c.title||''),start:Number(c.start_time),end:Number(c.end_time)})),cues:[],directory:dir};
    const subtitles={...(meta.automatic_captions||{}),...(meta.subtitles||{})};
    const languages=Object.keys(subtitles).sort((a,b)=>(/^zh|^ai-zh/.test(a)?0:/^en/.test(a)?1:2)-(/^zh|^ai-zh/.test(b)?0:/^en/.test(b)?1:2));
    for(const language of languages.slice(0,3)) {
      const choices=(subtitles[language]||[]).filter(s=>['json','json3','vtt','srt'].includes(s.ext));
      for(const sub of choices.slice(0,2)) {
        try {
          const valid=await validateSourceUrl(sub.url,subtitleHosts);
          const response=await fetch(valid,{redirect:'error',signal:AbortSignal.timeout(20000)});if(!response.ok)continue;
          const bytes=await readLimited(response,8*1024*1024);
          result.cues=parseTranscript(bytes.toString('utf8'),sub.ext.startsWith('json')?'json':sub.ext);
          if(result.cues.length){result.basis='平台字幕';return result;}
        }catch{/* A missing subtitle does not turn the title into video evidence. */}
      }
    }
    result.basis='音轨转写';return result;
  }
  async audio(material) {
    const dir=material.directory;
    await this.run('yt-dlp',['--ignore-config','--no-playlist','--playlist-items','1','--no-progress','--socket-timeout','15','--retries','1','--max-filesize','300M','-f','bestaudio/best','-o','media.%(ext)s','--',material.url],{cwd:dir,timeout:240000});
    const file=readdirSync(dir).find(n=>/^media\.[a-zA-Z0-9]+$/.test(n)&&!n.endsWith('.part'));
    if(!file)throw new SourceError('audio_missing','未能取得视频音轨');
    const output=join(dir,'audio.mp3');
    await this.run('ffmpeg',['-nostdin','-y','-v','error','-i',join(dir,file),'-vn','-ac','1','-ar','16000','-c:a','libmp3lame','-b:a','32k',output],{cwd:dir,timeout:180000});
    return output;
  }
  cleanup(taskId) {
    if(!/^[a-zA-Z0-9_-]+$/.test(taskId))return;
    const dir=resolve(this.rootDir,'media',taskId);
    try{if(lstatSync(dir).isSymbolicLink())return;for(const name of readdirSync(dir)){if(!/^(media\.[a-zA-Z0-9.]+|audio\.mp3)$/.test(name))continue;const path=join(dir,name),s=lstatSync(path);if(s.isFile()&&!s.isSymbolicLink())unlinkSync(path);}}catch{}
  }
}
