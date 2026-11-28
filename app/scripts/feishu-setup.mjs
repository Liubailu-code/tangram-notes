import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { loadFeishuConfig, saveFeishuConfig, newPairing } from '../server/channels/feishu-config.mjs';

const app=dirname(dirname(fileURLToPath(import.meta.url)));
const root=process.env.TANGRAM_ROOT || resolve(app,'..','data');
const path=process.env.FEISHU_CONFIG || join(root,'feishu.json');
if (process.argv.includes('--check')) {
  try {
    const config=loadFeishuConfig(path);
    console.log(config?'飞书配置已就绪。首次绑定是否完成请启动服务后检查。':'尚未配置飞书，请运行 npm run setup:feishu');
  } catch(e) {console.error(e.message);process.exitCode=1;}
} else if (!process.stdin.isTTY) {
  console.error('请在交互式终端中运行 npm run setup:feishu；密钥只在本机输入，不通过聊天发送。');process.exitCode=1;
} else {
  let hidden=false;
  const output=new Writable({write(chunk,encoding,done){if(!hidden)process.stdout.write(chunk);done();}});
  const rl=createInterface({input:process.stdin,output,terminal:true});
  try {
    console.log('飞书接入验证版：只保存和阅读，尚未启用 AI 与视频解析。\n配置不会打印 App Secret。');
    if(existsSync(path)) {
      const replace=await rl.question('已有飞书配置。重新配置会替换应用凭证，继续请输入 yes：');
      if(replace.trim()!=='yes')process.exitCode=0;
      else await configure();
    } else await configure();
    async function configure() {
      const appId=(await rl.question('App ID（cli_ 开头）：')).trim();
      process.stdout.write('App Secret（输入不显示）：');hidden=true;
      let appSecret;
      try {appSecret=(await rl.question('')).trim();} finally {hidden=false;process.stdout.write('\n');}
      if(!/^cli_[a-zA-Z0-9_-]+$/.test(appId)||!appSecret||/[\r\n]/.test(appSecret))throw new Error('App ID 或 App Secret 格式不正确，未保存');
      const pair=newPairing();
      saveFeishuConfig(path,{version:1,enabled:true,appId,appSecret,allowedOpenIds:[],pairingHash:pair.pairingHash,pairingExpiresAt:pair.pairingExpiresAt});
      console.log('配置已保存：'+path+'\n下一步启动或重启笔记服务（本机为 npm start，服务器由配置脚本负责）。再到飞书后台保存长连接并订阅 im.message.receive_v1，发布版本。\n随后在机器人单聊发送：绑定 '+pair.code+'\n绑定码 30 分钟内有效，只在你自己的机器人单聊使用。过期可重新运行向导。');
    }
  } catch(e) {console.error(e.message);process.exitCode=1;} finally {rl.close();}
}
