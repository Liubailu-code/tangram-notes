import { VideoSource } from '../server/sources/video.mjs';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root=process.env.TANGRAM_ROOT||resolve('.tmp/video-probe');mkdirSync(root,{recursive:true});
const video=new VideoSource({rootDir:root});
const urls=process.argv.slice(2);
if(!urls.length)throw new Error('请通过命令参数提供待验证的视频链接');
for(let i=0;i<urls.length;i++) {
  try {const material=await video.prepare(urls[i],'probe_'+Date.now()+'_'+i,4*3600);console.log(JSON.stringify({input:urls[i],ok:true,url:material.url,title:material.title,duration:material.duration,chapters:material.chapters.length,subtitleCues:material.cues.length,basis:material.basis}));}
  catch(error){console.log(JSON.stringify({input:urls[i],ok:false,code:error.code||error.name,message:error.message}));}
}
