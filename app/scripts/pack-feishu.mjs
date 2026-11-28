import { mkdirSync, mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app=dirname(dirname(fileURLToPath(import.meta.url)));
mkdirSync(join(app,'.tmp'),{recursive:true});
const stage=mkdtempSync(join(app,'.tmp','feishu-package-'));
for(const dir of ['server','dist','deploy'])cpSync(join(app,dir),join(stage,dir),{recursive:true});
mkdirSync(join(stage,'scripts'));
for(const file of ['feishu-setup.mjs','model-setup.mjs','feishu-check.mjs','feishu-resource-check.mjs','feishu-navigation-check.mjs','feishu-notes-check.mjs','feishu-menu-check.mjs','feishu-diagnose.mjs','feishu-retry-images.mjs','processing-check.mjs','processing-admin.mjs','video-probe.mjs','backup.mjs','backup-check.mjs','import-snapshot.mjs'])cpSync(join(app,'scripts',file),join(stage,'scripts',file));
const original=JSON.parse(readFileSync(join(app,'package.json'),'utf8'));
writeFileSync(join(stage,'package.json'),JSON.stringify({name:'tangram-feishu-runtime',version:'0.1.0',private:true,type:'module',engines:{node:'>=22.13'},scripts:{start:'node server/main.mjs','setup:feishu':'node scripts/feishu-setup.mjs'},dependencies:{'@larksuiteoapi/node-sdk':original.dependencies['@larksuiteoapi/node-sdk']}},null,2));
// Lock only the SDK's production dependency closure, copied from the tested application lock.
const source=JSON.parse(readFileSync(join(app,'package-lock.json'),'utf8'));
const packages={'':JSON.parse(readFileSync(join(stage,'package.json'),'utf8'))};
delete packages[''].scripts;delete packages[''].type;delete packages[''].private;
const seen=new Set();
function include(name,from='') {
  let current=from, key;
  for(;;){key=(current?current+'/':'')+'node_modules/'+name;if(source.packages[key])break;if(!current)throw new Error('Missing locked dependency '+name);current=current.includes('/node_modules/')?current.slice(0,current.lastIndexOf('/node_modules/')):'';}
  if(seen.has(key))return;seen.add(key);
  packages[key]=source.packages[key];
  for(const dep of Object.keys(source.packages[key].dependencies||{}))include(dep,key);
}
include('@larksuiteoapi/node-sdk');
writeFileSync(join(stage,'package-lock.json'),JSON.stringify({name:packages[''].name,version:'0.1.0',lockfileVersion:3,requires:true,packages},null,2));
const out=resolve(app,'.tmp','tangram-feishu.tar.gz');
const result=spawnSync('tar',['-czf',out,'-C',stage,'.'],{stdio:'inherit',windowsHide:true});
if(result.status!==0)throw new Error('打包失败');
console.log(JSON.stringify({archive:out,stage,dependencies:seen.size}));
