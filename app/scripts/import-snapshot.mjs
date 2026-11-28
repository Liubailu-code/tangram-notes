import { join } from 'node:path';
import { openDatabase } from '../server/store.mjs';
import { importSnapshot } from '../server/import-snapshot.mjs';
const root=process.env.TANGRAM_ROOT||'/var/lib/tangram',source=process.argv[2];
if(!source)throw new Error('需要指定已验证备份目录');
const db=openDatabase(join(root,'tangram.db'));
try{console.log(JSON.stringify(await importSnapshot(db,root,source,{commit:process.argv.includes('--commit')})));}finally{db.close();}
