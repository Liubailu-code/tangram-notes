import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { dirname,resolve,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelGateway } from '../server/models.mjs';
import { defaultProcessing } from '../server/processing-config.mjs';
import { saveFeishuConfig } from '../server/channels/feishu-config.mjs';

const app=dirname(dirname(fileURLToPath(import.meta.url))),root=process.env.TANGRAM_ROOT||resolve(app,'..','data');
if(!process.stdin.isTTY){console.error('请在交互式终端运行模型配置向导，密钥不要发送到聊天中。');process.exitCode=1;}
else {
  let hidden=false;const output=new Writable({write(chunk,encoding,done){if(!hidden)process.stdout.write(chunk);done();}});
  const rl=createInterface({input:process.stdin,output,terminal:true});
  try {
    console.log('配置后新图文将自动整理；历史笔记不会批量发送到模型。仅保存可用“仅保存：内容”。\n每日请求上限包含失败尝试，金额请以提供方账单为准。');
    const provider=(await rl.question('提供方：1 阿里云（含长音轨转写），2 DeepSeek（图文）[1]：')).trim()||'1';
    if(!['1','2'].includes(provider))throw new Error('提供方选项无效');
    const baseDefault=provider==='1'?'https://dashscope.aliyuncs.com/compatible-mode/v1':'https://api.deepseek.com';
    const baseUrl=(await rl.question(`OpenAI 兼容 API 地址 [${baseDefault}]：`)).trim()||baseDefault;
    process.stdout.write('API Key（输入不显示）：');hidden=true;let apiKey;
    try{apiKey=(await rl.question('')).trim();}finally{hidden=false;process.stdout.write('\n');}
    const textModel=(await rl.question(`文字模型 ID [${provider==='1'?'qwen-plus':'deepseek-flash'}]：`)).trim()||(provider==='1'?'qwen-plus':'deepseek-flash');
    const visionModel=(await rl.question(`图片模型 ID [${provider==='1'?'qwen3-vl-plus':'deepseek-flash'}]：`)).trim()||(provider==='1'?'qwen3-vl-plus':'deepseek-flash');
    const dailyRequests=Number((await rl.question('北京时间每天最多模型/转写提交请求数 [50]：')).trim()||50);
    if(!Number.isInteger(dailyRequests)||dailyRequests<1||dailyRequests>1000)throw new Error('请求上限应为 1～1000');
    const gateway=new ModelGateway({configPath:join(root,'gateway.json')});
    const text=gateway.saveProfile({name:'笔记文字模型',baseUrl,apiKey,model:textModel,jsonMode:true});
    const vision=gateway.saveProfile({name:'笔记图片模型',baseUrl,apiKey,model:visionModel,vision:true,jsonMode:true});
    gateway.saveDefaults({capture:vision.id,summarize:text.id});
    const settings={...defaultProcessing,enabled:true,dailyRequests,textProfileId:text.id,visionProfileId:vision.id};
    if(provider==='1') {
      const asrBaseUrl=(await rl.question('阿里云语音 API 根地址 [https://dashscope.aliyuncs.com/api/v1]：')).trim()||'https://dashscope.aliyuncs.com/api/v1';
      const u=new URL(asrBaseUrl);if(u.protocol!=='https:'||!/(^|\.)aliyuncs\.com$/.test(u.hostname))throw new Error('语音 API 地址必须为阿里云 HTTPS 地址');
      settings.asrProfileId=vision.id;settings.asrBaseUrl=asrBaseUrl;
    }
    const test=(await rl.question('现在发送一次很小的文字请求验证连接？[Y/n]：')).trim().toLowerCase();
    if(test!=='n'){await gateway.test(text.id);console.log('文字模型连接成功。图片和转写效果还需要实际材料验证。');}
    saveFeishuConfig(join(root,'processing.json'),settings);
    console.log('模型与调用上限已保存。重启服务后生效。新图文自动处理，旧笔记请打开后发送“整理”。');
  }catch(error){console.error('配置或连接验证未完成：'+String(error.message).replace(/sk-[a-zA-Z0-9_-]+/g,'[已隐藏]'));process.exitCode=1;}finally{rl.close();}
}
