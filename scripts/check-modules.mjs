import {execFileSync} from 'node:child_process';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
if(process.env.GITHUB_EVENT_NAME==='pull_request'){
  const prNum=/^refs\/pull\/(\d+)\//.exec(process.env.GITHUB_REF||'')?.[1];
  if(prNum)console.log(`CI Context: PR #${prNum} branch=${process.env.GITHUB_HEAD_REF||''}`);
}
const files=execFileSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8'}).split('\0').filter(file=>file.endsWith('.mjs'));
for(const file of files)execFileSync(process.execPath,['--check',resolve(root,file)],{stdio:'pipe',windowsHide:true});
console.log(JSON.stringify({checkedModules:files.length,syntax:'ok'}));
