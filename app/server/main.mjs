// 顶层装配：把 infra 实现注入 application，再启动 HTTP。
// 这就是"依赖注入"在 Node 里最朴素的样子——也证明了边界是真的可替换。

import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { openDatabase, Store } from "./store.mjs";
import { AssetStore } from "./assets.mjs";
import { ModelGateway } from "./llm.mjs";
import { bindGateway } from "./ingest.mjs";
import { bindWorkerCtx, kickWorker } from "./jobs.mjs";
import { createApp, startServer, appCtx } from "./api.mjs";
import { loadFeishuConfig } from "./channels/feishu-config.mjs";
import { startFeishu } from "./channels/feishu.mjs";
import { NoteProcessor } from "./processing.mjs";
import { loadProcessingConfig, defaultProcessing } from "./processing-config.mjs";
import { createHash } from 'node:crypto';

const APP = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = process.env.TANGRAM_ROOT || resolve(APP, "..", "data");
const PORT = Number(process.env.PORT || 5177);
const STATIC = process.env.TANGRAM_STATIC || join(APP, "dist");

mkdirSync(ROOT, { recursive: true });

const dbPath = join(ROOT, "tangram.db");
const db = openDatabase(dbPath);
const assetStore = new AssetStore(ROOT);
const gateway = new ModelGateway({ configPath: join(ROOT, "gateway.json"), db });
bindGateway(gateway);

// 唯一的 Store 实例：createApp 与 worker 必须共用，否则 worker 拿到 undefined
const store = new Store({ db });
let processingSettings=defaultProcessing;
try {processingSettings=loadProcessingConfig(join(ROOT,'processing.json'));}catch {console.error('[processing] 处理配置无效，自动整理未启用');}
const processor=new NoteProcessor({db,store,assets:assetStore,gateway,rootDir:ROOT,settings:processingSettings,notify(source,text,key){
  if(source?.channel!=='feishu')return;
  const id=createHash('sha256').update(key).digest('hex');
  db.prepare("INSERT OR IGNORE INTO feishu_outbox(id,app_id,chat_id,text,run_after) VALUES(?,?,?,?,?)").run(id,source.appId,source.chatId,text,Date.now());
}});
appCtx.processor=processor;
const captureApp = createApp({ db, rootDir: ROOT, assets: assetStore, staticDir: STATIC, store });
bindWorkerCtx({ db, rootDir: ROOT, assetStore, store: appCtx.store || store });

// 崩溃恢复：把上次没跑完的 running 任务重新排队
const stuck = db.prepare(`UPDATE jobs SET status='queued' WHERE status='running'`).run();
if (stuck.changes) console.log(`[recover] 重新排队 ${stuck.changes} 个中断任务`);
kickWorker();

const { server, port } = await startServer({
  port: PORT,
  db,
  rootDir: ROOT,
  staticDir: STATIC,
  assets: assetStore,
  store,
});

console.log(JSON.stringify({ ready: true, port, root: ROOT, db: dbPath, static: STATIC }));

try {
  const config = loadFeishuConfig(process.env.FEISHU_CONFIG || join(ROOT,"feishu.json"));
  if (config) {
    // The same durable capture handler serves the workspace and the channel.
    await startFeishu({db,store,config,processor,assets:assetStore,capture:body=>captureApp["POST /api/capture"]({body})});
  }
} catch {
  console.error('[feishu] 飞书未启动；请运行 npm run setup:feishu 检查配置，笔记工作台仍可使用');
}
processor.start();
