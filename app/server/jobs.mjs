// 作业队列（infra 层）：jobs 表 + 单 worker。
//
// 为什么必须有队列：图片处理是分钟级操作，用户会关窗口、断网、崩溃。
// 没有可恢复队列，第一周就会遇到"处理到一半丢了"。
//
// 单 worker 串行是刻意选择：SQLite 单写者，并发写只会互相等锁。

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.mjs";
import { AssetStore } from "./assets.mjs";
import { makeTitle, relatedCandidates, suggestHome, summarizeNode, getGateway } from "./ingest.mjs";
import { startRun } from "./agent-run.mjs";
import { DomainError } from "./lib/domain.mjs";
import { IMAGE_KNOWLEDGE_SYSTEM, imageKnowledgeInput } from './notes/knowledge-focus.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OCR_SCRIPT = join(HERE, "scripts", "ocr.ps1");
const PS = "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

let running = false;
let scheduled = false;
let wakeTimer = null;

export function enqueueJob(db, kind, payload, { dedupeKey } = {}) {
  const now = Date.now();
  if (dedupeKey) {
    const existing = db.prepare("SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('queued','running')").get(dedupeKey);
    if (existing) return existing.id;
  }
  const id = "job_" + randomUUID();
  db.prepare(
    `INSERT INTO jobs (id, kind, dedupe_key, payload, status, attempts, run_after, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(id, kind, dedupeKey || null, JSON.stringify(payload), "queued", 0, now, now, now);
  return id;
}

export function listJobs(db, { limit = 50 } = {}) {
  const rows = db
    .prepare(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`)
    .all(limit)
    .map((j) => ({ ...j, payload: safeJson(j.payload) }));
  const counts = db.prepare(`SELECT status, COUNT(*) c FROM jobs GROUP BY status`).all();
  return {
    jobs: rows,
    counts: Object.fromEntries(counts.map((c) => [c.status, c.c])),
    worker: { running, queued: rows.filter((r) => r.status === "queued").length },
  };
}

/** 触发 worker（幂等；重复调用不会启动第二个） */
export function kickWorker() {
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
  if (running) { scheduled = true; return; }
  running = true;
  setImmediate(async () => {
    try {
      await drain();
    } finally {
      running = false;
      if (scheduled) { scheduled = false; kickWorker(); }
      else if (workerCtx.db) {
        const next = workerCtx.db.prepare("SELECT MIN(run_after) at FROM jobs WHERE status='queued'").get();
        if (next.at != null) { wakeTimer = setTimeout(kickWorker, Math.max(50, next.at - Date.now())); wakeTimer.unref(); }
      }
    }
  });
}

async function drain() {
  // worker 需要自己的 Store 实例，但共享同一个 db 句柄
  const { db, store, assetStore, rootDir } = workerCtx;
  if (!db) return;
  for (;;) {
    const job = db
      .prepare(`SELECT * FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY created_at LIMIT 1`)
      .get(Date.now());
    if (!job) break;
    const payload = safeJson(job.payload) || {};
    if (job.kind === "summarize") {
      const dependency = db.prepare("SELECT MIN(run_after) at FROM jobs WHERE kind='ocr' AND status IN ('queued','running') AND json_extract(payload, '$.nodeId')=?").get(payload.nodeId);
      if (dependency.at != null) {
        db.prepare("UPDATE jobs SET run_after=? WHERE id=?").run(Math.max(Date.now()+100, dependency.at+100), job.id);
        continue;
      }
    }
    db.prepare(`UPDATE jobs SET status='running', attempts = attempts + 1, updated_at = ? WHERE id = ?`)
      .run(Date.now(), job.id);
    const archived=payload.nodeId && db.prepare("SELECT status,deleted_at FROM nodes WHERE id=?").get(payload.nodeId);
    if(archived && (archived.deleted_at || archived.status==="archived")) {db.prepare("UPDATE jobs SET status='done',last_error=NULL,updated_at=? WHERE id=?").run(Date.now(),job.id);continue;}
    const trace=startRun(db,{kind:job.kind,nodeId:payload.nodeId,profileId:payload.profileId||"local"});
    trace.step("process",{attempt:job.attempts+1});
    try {
      if (job.kind === "ocr") await runOcr({ db, store, assetStore, rootDir, job, payload });
      else if (job.kind === "advise") await suggestAndRemember(db, store, payload.nodeId, payload.profileId);
      else if (job.kind === "extract") await runExtract({ db, store, job, payload });
      else if (job.kind === "summarize") await runSummarize({ db, store, assetStore, job, payload });
      else throw new Error(`未知作业类型 ${job.kind}`);
      trace.step("persist_result");trace.done({model:job.kind==="ocr"?"windows-ocr":getGateway()?.resolve?.(job.kind==="advise"?"relate":job.kind,payload.profileId)?.model||"local"});
      db.prepare(`UPDATE jobs SET status='done', updated_at=?, last_error=NULL WHERE id = ?`)
        .run(Date.now(), job.id);
    } catch (err) {
      trace.done({status:"failed",error:String(err.message||err).slice(0,350)});
      const attempts = job.attempts + 1;
      const dead = attempts >= 3;
      db.prepare(
        `UPDATE jobs SET status=?, last_error=?, updated_at=?, run_after=? WHERE id = ?`
      ).run(dead ? "dead" : "queued", String(err.message || err).slice(0, 800), Date.now(),
        Date.now() + Math.min(30000, 1000 * 2 ** attempts), job.id);
    }
  }
}

let workerCtx = {};
export function bindWorkerCtx(ctx) {
  workerCtx = ctx;
}

async function runOcr({ db, store, assetStore, rootDir, job, payload }) {
  const { nodeId, assetId, hash } = payload;
  const ext = payload.ext || assetStore.findExt(hash) || ".png";
  const imgPath = assetStore.resolve(hash, ext);
  if (!existsSync(imgPath)) throw new Error(`图片不存在：${hash}${ext}`);

  const outPath = assetStore.tmpPath(".json");
  const t0 = Date.now();
  let res;
  if(process.platform==='win32') {
    await runPowerShell(OCR_SCRIPT, ["-InPath", imgPath, "-OutPath", outPath], 120000);
    if (!existsSync(outPath)) throw new Error("OCR 未产出结果文件");
    res = JSON.parse(readFileSync(outPath, "utf8"));
    try { unlinkSync(outPath); } catch { /* 清理失败无害 */ }
  }else {
    const gateway=getGateway(),profile=gateway?.resolve('ocr',payload.profileId);
    if(!profile||profile.id==='local'||!profile.vision)throw new Error('原图已保存，请配置支持图片输入的收录模型');
    const mime=db.prepare('SELECT mime FROM assets WHERE id=?').get(assetId)?.mime||'image/png';
    const node=db.prepare('SELECT raw_text FROM nodes WHERE id=?').get(nodeId);
    const result=await gateway.run({task:'ocr',profileId:profile.id,system:IMAGE_KNOWLEDGE_SYSTEM,input:imageKnowledgeInput(node?.raw_text),images:[{mime,base64:readFileSync(imgPath).toString('base64')}],schema:{type:'object',required:['text'],properties:{text:{type:'string'}}},maxTokens:6000,timeoutMs:120000});
    res={ok:true,text:String(result.data?.text||''),engine:result.model,lang:'remote'};
  }
  if (!res.ok) throw new Error("OCR 失败：" + String(res.error || "").slice(0, 300));

  store.transaction(() => {
    if (db.prepare("SELECT 1 FROM asset_derivations WHERE asset_id=? AND kind='ocr_text' AND job_id=?").get(assetId, job.id)) return;
  // 记录派生来源（ADR-0006 §6.5.3）：哪次 OCR、什么引擎、什么置信度
  const text = res.text || "";
  db.prepare(
    `INSERT OR REPLACE INTO asset_derivations (asset_id, kind, engine, engine_ver, text, confidence, job_id, created_at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(assetId, "ocr_text", res.engine || "windows.ocr", res.lang || null, text, null, job.id, Date.now());

  const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(nodeId);
  if (!node) return;

  // 原文进 raw_text（只追加，永不覆盖），多图节点就是多段原文首尾相接。
  // body_md 只有在"还没有正文"时才用原文兜底 —— 有总结的节点不能被 OCR 覆写。
  const curRaw = String(node.raw_text || "");
  const merged = text.trim() ? (curRaw ? `${curRaw}\n\n${text}` : text) : curRaw;
  const patch = {};
  if (merged && merged !== curRaw) patch.raw_text = merged;
  if (!String(node.body_md || "").trim()) patch.body_md = merged;
  if (/^（待识别）/.test(node.title) || !node.title) {
    const guess = String(text || "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (guess) patch.title = guess;
  }
  if (Object.keys(patch).length) store.apply({ type: "node.update", id: nodeId, ...patch });

  // 自动归类建议：只写 event 之外的"建议"，落库由用户在确认页决定
  enqueueJob(db, "advise", { nodeId,profileId:payload.profileId }, { dedupeKey: "advice:" + nodeId });
  enqueueJob(db, "extract", { nodeId,profileId:payload.profileId, assetId, ms: Date.now() - t0 }, { dedupeKey: "extract:" + nodeId });
  });
}

/**
 * 把"agent 认为该放哪棵树"存成一条建议，但不移动节点。
 * 存哪？材料里没有新表可用，就不要为它造表 —— 复用 jobs 表太重，
 * 这里直接把建议塞进节点的一行临时记录：
 *   node_advice（见 schema.sql）
 * 这是唯一一处"不是事件"的写入，理由见 ADR-0010：
 * 建议是**可以被丢弃的推测**，不是知识，不该进 op log。
 */
async function suggestAndRemember(db, store, nodeId, profileId) {
  try {
    const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(nodeId);
    if (!node || node.deleted_at) return;
    const s = await suggestHome(db, { rawText: node.raw_text || node.body_md, title: node.title, profileId });
    db.prepare(
      `INSERT INTO node_advice (node_id, parent_id, root_id, reason, confidence, via, created_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(node_id) DO UPDATE SET
         parent_id=excluded.parent_id, root_id=excluded.root_id, reason=excluded.reason,
         confidence=excluded.confidence, via=excluded.via, created_at=excluded.created_at`
    ).run(nodeId, s.parentId || null, s.rootId || null, s.reason || "", s.confidence || 0, s.via || "local", Date.now());
  } catch (e) {
    // The queue retries independently; durable capture already succeeded.
    throw e;
  }
}

async function runExtract({ db, store, job, payload }) {
  const { nodeId } = payload;
  const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(nodeId);
  if (!node) return;
  const text = String(node.raw_text || node.body_md || "").trim();
  if (!text) return;

  // 标题：只有还是占位符时才让模型定，用户改过就不动
  if (/^（待识别）/.test(node.title) || !node.title) {
    const t = await makeTitle({ rawText: text, profileId:payload.profileId });
    if (t.title) store.apply({ type: "node.update", id: nodeId, title: t.title });
  }

  // 关系候选：只写 candidate 边（ADR-0008 后不是主流程，只在详情页展示）
  const cands = relatedCandidates(db, nodeId, `${node.title} ${text}`);
  for (const c of cands) {
    try {
      store.apply({
        type: "edge.create",
        src_id: nodeId,
        dst_id: c.id,
        rel: c.rel,
        origin: "ai",
        status: "candidate",
        confidence: c.confidence,
      });
    } catch { /* 重复边或词表外，忽略 */ }
  }
}

/** 用户勾了"帮我总结"才会入队这一条。产出的 Markdown 直接进 body_md。 */
async function runSummarize({ db, store, assetStore, job, payload }) {
  const { nodeId } = payload;
  const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(nodeId);
  if (!node || node.deleted_at) return;
  const raw = String(node.raw_text || "").trim();
  const body = String(node.body_md || "").trim();
  // 没有原文的纯手写节点，就把当前正文当材料
  const source = raw || body;
  if (!source) throw new Error("没有可总结的内容");

  const primary = db
    .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND deleted_at IS NULL ORDER BY ord LIMIT 1`)
    .get(nodeId);
  let imageBase64 = null;
  let mime = null;
  if (primary) {
    const hash = primary.asset_id.slice(7);
    const ext = assetStore.findExt(hash) || ".png";
    const p = assetStore.resolve(hash, ext);
    if (existsSync(p)) {
      imageBase64 = readFileSync(p).toString("base64");
      mime = db.prepare(`SELECT mime FROM assets WHERE hash = ?`).get(hash)?.mime || "image/png";
    }
  }

  const r = await summarizeNode({
    rawText: raw,
    imageBase64,
    mime,
    caption: primary?.caption || null,
    existingMd: node.summary_at ? body : "",
    profileId:payload.profileId,
  });
  if (!r.markdown) throw new Error("总结为空");
  store.apply({ type: "node.summarize", id: nodeId, summary_md: r.markdown, model: r.model || r.via });
}

function runPowerShell(script, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    // 注意：sandbox 下 stdio:'pipe' 会 EPERM，所以用 'ignore'，
    // 结果通过脚本自己写的 JSON 文件传回来（见 ocr.ps1）。
    const child = spawn(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error("OCR 超时"));
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`powershell exit ${code}`));
    });
  });
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

export { DomainError, AssetStore };
