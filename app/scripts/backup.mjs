import { join,resolve } from 'node:path';
import { createBackup,verifyBackup,restoreBackup } from '../server/backup.mjs';
const root=process.env.TANGRAM_ROOT||resolve('..','data');
const [command='create',target,destination]=process.argv.slice(2);
try {
  if(command==='create'){
    const name=new Date().toISOString().replace(/[:.]/g,'-'),dir=target||join(root,'backups',name);
    const result=await createBackup(root,dir);await verifyBackup(dir);console.log(JSON.stringify({...result,verified:true}));
  }else if(command==='verify')console.log(JSON.stringify(await verifyBackup(target)));
  else if(command==='restore')console.log(JSON.stringify(await restoreBackup(target,destination)));
  else throw new Error('命令应为 create、verify 或 restore');
}catch(error){console.error(error.message);process.exitCode=1;}
