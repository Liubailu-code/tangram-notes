// HTTP API：UI 只通过这些接口说话（等价于 Tauri IPC）。
// 设计原则：每个端点对应一个 use case，不暴露 SQL，不暴露 provider 名。

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { join, extname, normalize } from "node:path";
import { Store, openDatabase, replayCheck, rebuildProjection } from "./store.mjs";
import { AssetStore, imageSize } from "./assets.mjs";
import { DomainError, RELS, REL_NAMES, NODE_KINDS, NODE_LEVELS, ASSET_ROLES, NODE_COLORS } from "./lib/domain.mjs";
import { search, subgraph, fullGraph, shapeNode, shapeEdge } from "./search.mjs";
import { listTrees, treeOf, ancestorsOf, pathOf, starredNodes, looseNodes } from "./tree.mjs";
import { listCollections, collectionNodes, collectionsOfNode } from "./tree.mjs";
import { buildExportPlan } from "./export-plan.mjs";
import { relatedCandidates, llmStatus, suggestHome, getGateway } from "./ingest.mjs";
import { listJobs, kickWorker, enqueueJob } from "./jobs.mjs";
import { readRun } from "./agent-run.mjs";
import { writeExport } from "./export-writer.mjs";

// createApp 装配好的上下文，供 main 拿去喂 worker（避免第二个 Store / 第二条连接）
export const appCtx = { store: null, db: null, assetStore: null };

const MIME = {  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

export function createApp({ db, rootDir, assets, staticDir, store: injectedStore }) {
  const store = injectedStore || new Store({ db });
  const assetStore = assets || new AssetStore(rootDir);
  const startedAt = Date.now();
  appCtx.store = store;
  appCtx.db = db;
  appCtx.assetStore = assetStore;

  const api = {
    "GET /api/processing": () => ({configured:appCtx.processor?.configured()||false,automatic:appCtx.processor?.automatic()||false,tasks:db.prepare('SELECT id,node_id,status,stage,error,created_at FROM processing_tasks ORDER BY created_at DESC LIMIT 100').all()}),
    "GET /api/nodes/:id/materials": ({params}) => ({materials:db.prepare('SELECT id,kind,text,metadata,engine,created_at FROM note_materials WHERE node_id=? ORDER BY created_at,id').all(params.id).map(row=>({...row,metadata:JSON.parse(row.metadata)})),drafts:db.prepare('SELECT id,title,body_md,created_at FROM note_drafts WHERE node_id=? ORDER BY created_at DESC').all(params.id)}),
    "POST /api/nodes/:id/process": ({params}) => appCtx.processor?.enqueue(params.id,{}, {explicit:true})||{queued:false,reason:'自动整理服务尚未初始化'},
    "POST /api/nodes/:id/drafts/:draftId/accept": ({params}) => {
      const draft=db.prepare('SELECT body_md FROM note_drafts WHERE id=? AND node_id=?').get(params.draftId,params.id);
      if(!draft)throw new DomainError('not_found','候选草稿不存在');
      store.transaction(()=>{
        store.apply({type:'node.summarize',id:params.id,summary_md:draft.body_md,model:'user-accepted-draft',actor:'user'});
        db.prepare("UPDATE processing_tasks SET status='done' WHERE node_id=? AND status='review'").run(params.id);
      });return {ok:true};
    },
    "GET /api/models": () => getGateway()?.view() || {profiles:[],defaults:{capture:"local",summarize:"local"}},
    "POST /api/models/profiles": ({body}) => {
      if(!getGateway()) throw new DomainError("invalid","模型服务尚未初始化");
      return getGateway().saveProfile(body);
    },
    "POST /api/models/defaults": ({body}) => getGateway().saveDefaults(body),
    "POST /api/models/profiles/:id/delete": ({params}) => getGateway().deleteProfile(params.id),
    "POST /api/models/test": async ({body}) => getGateway().test(body.profileId),
    "GET /api/agent/runs/:id": ({params}) => {
      const run=readRun(db,params.id);if(!run)throw new DomainError("not_found","处理记录不存在");return run;
    },
    // ---------- 元信息 ----------
    "GET /api/bootstrap": () => ({
      stats: store.stats(),
      relations: REL_NAMES.map((r) => ({ rel: r, ...RELS[r] })),
      kinds: NODE_KINDS,
      levels: NODE_LEVELS,
      assetRoles: ASSET_ROLES,
      // 调色板随 bootstrap 下发，前端不硬编码色值（换色只需改 domain.mjs）
      colors: Object.entries(NODE_COLORS).map(([key, v]) => ({ key, ...v })),
      llm: llmStatus(),
      feature: {
        // 诚实标注：demo 里哪些是占位实现
        vectorSearch: "hash-embedding-placeholder",
        cteMaxDepth: 3,
      },
    }),

    "GET /api/graph": ({ query }) => {
      const includeCandidates = query.get("candidates") === "1";
      const limit = Number(query.get("limit") || 1500);
      return fullGraph(db, { limit, includeCandidates });
    },

    "GET /api/subgraph": ({ query }) => {
      const seed = query.get("seed");
      if (!seed) throw new DomainError("invalid", "缺少 seed");
      return subgraph(db, [seed], {
        depth: Number(query.get("depth") || 2),
        includeCandidates: query.get("candidates") === "1",
      });
    },

    // ---------- 树 ----------
    // 主视图就是这一组接口：领域树列表 + 单棵树的展开 + 祖先链（面包屑）
    "POST /api/ask": ({ body }) => ({ answer: "原型占位回答", question: String(body?.question || ""), citations: [] }),
    "GET /api/trees": () => listTrees(db),

    "GET /api/trees/:id": ({ params, query }) => {
      const maxNodes = Number(query.get("limit") || 5000);
      const t = treeOf(db, params.id, { maxNodes });
      if (!t.root) throw new DomainError("not_found", "节点不存在");
      return { ...t, ancestors: ancestorsOf(db, params.id) };
    },

    /** 只取祖先链：折叠状态下显示面包屑，不必拉整棵树 */
    "GET /api/nodes/:id/ancestors": ({ params }) => ({
      ancestors: ancestorsOf(db, params.id),
    }),

    /** 完整路径（根 → 自己），面包屑与"建议归入 A / B / C"用 */
    "GET /api/nodes/:id/path": ({ params }) => ({ path: pathOf(db, params.id) }),

    /** 侧栏的收藏区。收藏是用户意图，进 op log。 */
    "GET /api/stars": () => ({ items: starredNodes(db) }),

    /**
     * 侧栏的「未归类」区。它取代了原来的独立「待确认」页：
     * 每条带缩略图、处理状态、agent 建议，操作就在这一行里完成。
     */
    "GET /api/loose": () => ({ items: looseNodes(db).map((n) => enrichInboxRow(db, n)) }),

    "POST /api/nodes/:id/color": ({ params, body }) => {
      const ev = store.apply({ type: "node.color", id: params.id, color: body.color ?? null });
      return { events: ev.map((e) => e.kind), color: body.color ?? null };
    },

    "POST /api/nodes/:id/star": ({ params, body }) => {
      const ev = store.apply({ type: "node.star", id: params.id, starred: body.starred !== false });
      return { events: ev.map((e) => e.kind), starred: body.starred !== false };
    },

    // ---------- 收藏夹 ----------
    // 内置「收藏」夹（id 固定 col_starred）不参与增删改：它的内容是星标，
    // 接口上仍然能让前端统一按"一个收藏夹"来渲染。
    "GET /api/collections": () => listCollections(db),

    "GET /api/collections/:id": ({ params, query }) =>
      collectionNodes(db, params.id, { limit: Number(query.get("limit") || 200) }),

    /** 这条笔记被放进了哪几个收藏夹（详情页的"在 N 个夹子里"） */
    "GET /api/nodes/:id/collections": ({ params }) => ({
      items: collectionsOfNode(db, params.id),
      starred: !!db.prepare(`SELECT starred_at FROM nodes WHERE id = ?`).get(params.id)?.starred_at,
    }),

    "POST /api/collections/transfer-item": ({ body }) => {
      const { nodeId, to, from = null } = body;
      store.transaction(() => {
        const target = db.prepare("SELECT * FROM collections WHERE id = ? AND deleted_at IS NULL").get(to);
        if (!target) throw new DomainError("not_found", "目标收藏夹不存在");
        const source = from ? db.prepare("SELECT * FROM collections WHERE id = ? AND deleted_at IS NULL").get(from) : null;
        if (from && !source) throw new DomainError("not_found", "来源收藏夹不存在");
        if (from === to) return;
        store.apply(target.is_default ? { type: "node.star", id: nodeId, starred: true } : { type: "collection.addItem", collectionId: to, nodeId });
        if (source) store.apply(source.is_default ? { type: "node.star", id: nodeId, starred: false } : { type: "collection.removeItem", collectionId: from, nodeId });
      });
      return { ok: true };
    },

    "POST /api/collections": ({ body }) => {
      const ev = store.apply({
        type: "collection.create",
        title: body.title,
        parentId: body.parentId ?? body.parent_id ?? null,
      });
      return { id: ev[0].target_id };
    },
    "PATCH /api/collections/:id": ({ params, body }) => {
      const ev = store.apply({ type: "collection.rename", id: params.id, title: body.title });
      return { events: ev.map((e) => e.kind) };
    },
    "POST /api/collections/:id/move": ({ params, body }) => {
      const ev = store.apply({
        type: "collection.move",
        id: params.id,
        parentId: body.parentId ?? body.parent_id ?? null,
      });
      return { events: ev.map((e) => e.kind) };
    },
    "DELETE /api/collections/:id": ({ params }) => {
      store.apply({ type: "collection.delete", id: params.id });
      return { ok: true };
    },
    "POST /api/collections/:id/items": ({ params, body }) => {
      const ev = store.apply({
        type: "collection.addItem",
        collectionId: params.id,
        nodeId: body.nodeId ?? body.node_id,
      });
      return { events: ev.map((e) => e.kind) };
    },
    "DELETE /api/collections/:id/items/:nodeId": ({ params }) => {
      const ev = store.apply({
        type: "collection.removeItem",
        collectionId: params.id,
        nodeId: params.nodeId,
      });
      return { events: ev.map((e) => e.kind) };
    },

    /** 拖拽挂载的唯一写入口 */
    "POST /api/nodes/:id/move": ({ params, body }) => {
      const ev = store.apply({
        type: "node.move",
        id: params.id,
        parentId: body.parentId ?? body.parent_id ?? null,
      });
      return { events: ev.map((e) => e.kind) };
    },

    "GET /api/nodes/:id": ({ params }) => {
      const n = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(params.id);
      if (!n) throw new DomainError("not_found", "节点不存在");
      const assets = db
        .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND deleted_at IS NULL ORDER BY ord`)
        .all(params.id)
        .map((a) => ({ ...a, url: `/assets/${a.asset_id.slice(7)}` }));
      const edges = db
        .prepare(`SELECT * FROM edges WHERE (src_id = ? OR dst_id = ?) AND deleted_at IS NULL`)
        .all(params.id, params.id)
        .map(shapeEdge);
      const tags = db
        .prepare(`SELECT tag FROM node_tags WHERE node_id = ? AND deleted_at IS NULL ORDER BY tag`)
        .all(params.id)
        .map((r) => r.tag);
      const derivations = db
        .prepare(
          `SELECT d.* FROM asset_derivations d JOIN node_assets na ON na.asset_id = d.asset_id
            WHERE na.node_id = ? AND na.deleted_at IS NULL ORDER BY d.created_at DESC`
        )
        .all(params.id);
      const redirect = db.prepare(`SELECT * FROM node_redirects WHERE from_id = ?`).get(params.id);
      // 保留已有归类建议数据；笔记详情界面不再展示建议条。
      const advice = db.prepare(`SELECT * FROM node_advice WHERE node_id = ?`).get(params.id);
      let suggestion = null;
      if (advice) {
        const p = advice.parent_id
          ? db.prepare(`SELECT id, title FROM nodes WHERE id = ?`).get(advice.parent_id)
          : null;
        suggestion = {
          parentId: advice.parent_id,
          parentTitle: p?.title || null,
          reason: advice.reason,
          confidence: advice.confidence,
          via: advice.via,
        };
      }
      // 图片的 OCR 派生文本（原始数据之一），详情页折叠展示
      const materials=db.prepare("SELECT id,kind,text,engine,created_at FROM note_materials WHERE node_id=? AND kind<>'source' ORDER BY created_at,id").all(params.id);
      const drafts=db.prepare('SELECT id,title,body_md,created_at FROM note_drafts WHERE node_id=? ORDER BY created_at DESC,rowid DESC LIMIT 5').all(params.id);
      const processing=db.prepare('SELECT status,stage,error FROM processing_tasks WHERE node_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(params.id)||null;
      return { node: shapeNode(n, db), assets, edges, tags, derivations, materials,drafts,processing, redirect: redirect || null, suggestion };
    },

    // ---------- 写路径：全部走 Store.apply ----------
    "POST /api/nodes": ({ body }) => {
      const ev = store.apply({ type: "node.create", ...body, actor: body.actor || "user" });
      return { id: ev[0].target_id, events: ev.length };
    },
    "PATCH /api/nodes/:id": ({ params, body }) => {
      const ev = store.apply({ type: "node.update", id: params.id, ...body });
      return { events: ev.length };
    },
    "DELETE /api/nodes/:id": ({ params }) => {
      store.apply({ type: "node.delete", id: params.id });
      return { ok: true };
    },
    "POST /api/nodes/:id/merge": ({ params, body }) => {
      const ev = store.apply({
        type: "node.merge",
        keepId: params.id,
        mergeIds: body.mergeIds || [],
        strategy: body.strategy,
      });
      return { events: ev.map((e) => e.kind) };
    },

    "POST /api/edges": ({ body }) => {
      const ev = store.apply({ type: "edge.create", ...body });
      return { id: ev[0].target_id };
    },
    "POST /api/edges/:id/confirm": ({ params }) => {
      store.apply({ type: "edge.confirm", id: params.id });
      return { ok: true };
    },
    "POST /api/edges/:id/reject": ({ params }) => {
      store.apply({ type: "edge.reject", id: params.id });
      return { ok: true };
    },
    "DELETE /api/edges/:id": ({ params }) => {
      store.apply({ type: "edge.delete", id: params.id });
      return { ok: true };
    },

    "POST /api/nodes/:id/tags": ({ params, body }) => {
      store.apply({ type: "tag.add", node_id: params.id, tag: body.tag });
      return { ok: true };
    },
    "DELETE /api/nodes/:id/tags/:tag": ({ params }) => {
      store.apply({ type: "tag.remove", node_id: params.id, tag: params.tag });
      return { ok: true };
    },

    "POST /api/nodes/:id/assets/:assetId/annotate": ({ params, body }) => {
      store.apply({
        type: "asset.annotate",
        node_id: params.id,
        asset_id: params.assetId,
        role: body.role || "supporting",
        caption: body.caption,
      });
      return { ok: true };
    },
    "POST /api/nodes/:id/assets/:assetId/detach": ({ params, body }) => {
      store.apply({
        type: "asset.detach",
        node_id: params.id,
        asset_id: params.assetId,
        role: body.role || "supporting",
      });
      return { ok: true };
    },
    "POST /api/nodes/:id/assets/reorder": ({ params, body }) => {
      store.apply({ type: "asset.reorder", node_id: params.id, order: body.order || [] });
      return { ok: true };
    },
    "POST /api/nodes/:id/assets/:assetId/make-primary": ({ params }) => {
      const cur = db
        .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND asset_id = ? AND deleted_at IS NULL`)
        .all(params.id, params.assetId);
      if (!cur.length) throw new DomainError("not_found", "图片未挂在该节点上");
      const role = cur[0].role;
      // 先卸下现有主图，再把这个设为主图（部分唯一索引不允许两个 primary）
      const old = db
        .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND role='primary' AND deleted_at IS NULL`)
        .get(params.id);
      const cmds = [];
      if (old) cmds.push({ type: "asset.detach", node_id: params.id, asset_id: old.asset_id, role: "primary" });
      cmds.push({ type: "asset.detach", node_id: params.id, asset_id: params.assetId, role });
      store.applyBatch(cmds);
      store.apply({ type: "asset.attach", node_id: params.id, asset_id: params.assetId, role: "primary", caption: cur[0].caption });
      // 重挂为 supporting 兜底：若原 role 是 primary 则不再补挂
      if (role !== "primary" && role !== "supporting") {
        store.apply({ type: "asset.attach", node_id: params.id, asset_id: params.assetId, role: "supporting", caption: cur[0].caption });
      }
      return { ok: true };
    },

    // ---------- Inbox（= 确认页：这条东西该放哪，要不要总结） ----------
    "GET /api/inbox": () => {
      const nodes = db
        .prepare(
          `SELECT n.* FROM nodes n WHERE n.status = 'inbox' AND n.deleted_at IS NULL
            ORDER BY n.created_at DESC`
        )
        .all()
        .map((n) => enrichInboxRow(db, shapeNode(n, db)));
      return { items: nodes, total: nodes.length };
    },

    /**
     * 确认入库。这是主线上最重要的一次点击：
     *   放哪棵树（parentId，可空 → 未归类）
     *   要不要总结（summarize: true → 入队 summarize 作业）
     * 节点立刻变 active（这样它马上出现在树里），总结异步补上。
     */
    "POST /api/inbox/:id/accept": async ({ params, body }) => {
      const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(params.id);
      if (!node) throw new DomainError("not_found", "节点不存在");
      const parentId = body.parentId ?? body.parent_id ?? null;

      store.apply({
        type: "inbox.accept",
        node_id: params.id,
        title: body.title,
        level: body.level,
      });
      if (parentId) {
        try {
          store.apply({ type: "node.move", id: params.id, parentId });
        } catch (err) {
          // 归类失败不该把整条确认回滚：节点已经在树里（未归类区），用户能再拖
          if (!(err instanceof DomainError)) throw err;
        }
      }
      if (body.summarize) {
        enqueueJob(db, "summarize", { nodeId: params.id }, { dedupeKey: `sum:${params.id}` });
        kickWorker();
      }
      return { ok: true, summarize: !!body.summarize, parentId };
    },
    "POST /api/inbox/:id/reject": ({ params }) => {
      store.apply({ type: "inbox.reject", node_id: params.id, rejectEdges: [] });
      return { ok: true };
    },
    "POST /api/inbox/accept-all": ({ body }) => {
      const ids = body.ids || db.prepare(`SELECT id FROM nodes WHERE status='inbox' AND deleted_at IS NULL`).all().map((r) => r.id);
      let n = 0;
      for (const id of ids) {
        try {
          store.apply({ type: "inbox.accept", node_id: id });
          const advice = db.prepare(`SELECT parent_id FROM node_advice WHERE node_id = ?`).get(id);
          if (advice?.parent_id) {
            try { store.apply({ type: "node.move", id, parentId: advice.parent_id }); } catch { /* 环或已删，留未归类 */ }
          }
          n++;
        } catch { /* 单条失败不阻断整批，UI 会刷新看到剩下的 */ }
      }
      return { accepted: n };
    },

    // ---------- 总结（用户主动触发，可重跑） ----------
    "POST /api/nodes/:id/summarize": ({ params, body }) => {
      if(appCtx.processor?.configured() && !body.profileId) {
        const result=appCtx.processor.enqueue(params.id,{}, {explicit:true});
        if(!result.queued)throw new DomainError('invalid',result.reason||'暂不能整理');
        return {jobId:result.taskId,queued:true};
      }
      const n = db.prepare(`SELECT id FROM nodes WHERE id = ? AND deleted_at IS NULL`).get(params.id);
      if (!n) throw new DomainError("not_found", "节点不存在");
      const jobId = enqueueJob(
        db,
        "summarize",
        { nodeId: params.id, profileId:getGateway()?.resolve?.("summarize",body.profileId)?.id || "local" },
        { dedupeKey: `sum:${params.id}` }
      );
      kickWorker();
      return { jobId, queued: true };
    },

    /** 重新建议归类（用户改了原文或建了新树之后可以重跑） */
    "POST /api/nodes/:id/suggest-home": async ({ params }) => {
      const n = db.prepare(`SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL`).get(params.id);
      if (!n) throw new DomainError("not_found", "节点不存在");
      const s = await suggestHome(db, { rawText: n.raw_text || n.body_md, title: n.title });
      db.prepare(
        `INSERT INTO node_advice (node_id, parent_id, root_id, reason, confidence, via, created_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(node_id) DO UPDATE SET
           parent_id=excluded.parent_id, root_id=excluded.root_id, reason=excluded.reason,
           confidence=excluded.confidence, via=excluded.via, created_at=excluded.created_at`
      ).run(params.id, s.parentId || null, s.rootId || null, s.reason || "", s.confidence || 0, s.via || "local", Date.now());
      return s;
    },

    // ---------- 检索 ----------
    "GET /api/search": ({ query }) => {
      const q = query.get("q") || "";
      const limit = Number(query.get("limit") || 20);
      return { q, hits: search(db, q, { limit }) };
    },

    // ---------- 摄取 ----------
    /**
     * 对话框式录入：一次提交里可以同时有多张图和多段文字，它们属于**同一条知识**。
     * 请求形状：{ items: [{group?: "g1", kind:"text"|"image", ...}] }
     * 同一个 group 的条目合并成一个节点（第一张图/第一段文字建节点，其余挂上去）。
     * 不带 group 的条目各自成一个节点，方便脚本批量导入。
     */
    "POST /api/capture": ({ body }) => {
      const items = body.items;
      validateCapture(items);
      const requestId = body.requestId;
      if (requestId != null && (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(requestId))) {
        throw new DomainError("invalid", "无效的请求编号");
      }
      const captureProfileId=getGateway()?.resolve?.("capture",body.captureProfileId)?.id || "local";
      const summaryProfileId=getGateway()?.resolve?.("summarize",body.summaryProfileId)?.id || "local";
      const saveOnly = body.saveOnly === true;
      if (saveOnly && body.summarize) throw new DomainError("invalid", "仅保存时不能同时生成总结");
      const fingerprint = createHash("sha256").update(JSON.stringify({ items, summarize: body.summarize === true, captureProfileId,summaryProfileId, ...(saveOnly ? {saveOnly:true} : {}) })).digest("hex");
      const result = store.transaction(() => {
        if (requestId) {
          const previous = db.prepare("SELECT * FROM capture_requests WHERE id = ?").get(requestId);
          if (previous) {
            if (previous.fingerprint !== fingerprint) throw new DomainError("invalid", "同一请求编号不能用于不同内容");
            return JSON.parse(previous.response);
          }
        }
        const groups = new Map();
        items.forEach((it, i) => {
          const key = it.group == null ? Symbol(i) : String(it.group);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(it);
        });
        const results = [...groups.values()].map(groupItems => ingestGroup({ items: groupItems.map(item=>({...item,saveOnly})), db, store, assetStore }));
        for(const result of results) {
          for(const job of db.prepare("SELECT id,payload FROM jobs WHERE status='queued' AND json_extract(payload,'$.nodeId')=?").all(result.nodeId)) {
            db.prepare("UPDATE jobs SET payload=? WHERE id=?").run(JSON.stringify({...JSON.parse(job.payload),profileId:captureProfileId}),job.id);
          }
        }
        if (body.summarize === true) for (const result of results) enqueueJob(db, "summarize", { nodeId: result.nodeId,profileId:summaryProfileId }, { dedupeKey: "sum:" + result.nodeId });
        const response = { results, saved: true };
        if (requestId) db.prepare("INSERT INTO capture_requests VALUES (?,?,?,?)").run(requestId, fingerprint, JSON.stringify(response), Date.now());
        return response;
      });
      kickWorker();
      return result;
    },

    // ---------- 事件 ----------
    "GET /api/events": ({ query }) => {
      const sinceSeq = Number(query.get("since") || 0);
      const limit = Number(query.get("limit") || 100);
      const rows = store.events({ sinceSeq, limit });
      return { events: rows, lastSeq: store.lastSeq() };
    },
    "GET /api/events/health": () => replayCheck(db),
    "POST /api/events/rebuild": () => ({ events: rebuildProjection(db) }),

    // ---------- 任务 ----------
    "GET /api/jobs": () => listJobs(db),

    // ---------- 导出 ----------
    "POST /api/export/plan": ({ body }) => {
      const plan = makePlan(db, body);
      return {
        root: plan.root,
        files: plan.files.map((f) => ({ name: f.name, role: f.role, bytes: f.content.length })),
        assets: plan.assets,
      };
    },
    "POST /api/export/run": ({ body }) => {
      const plan = makePlan(db, body);
      const written = writeExport(plan, {
        outDir: join(rootDir, "exports"),
        assetStore,
        copyAssets: body.includeAssets !== false,
      });
      return written;
    },

    // ---------- 诊断 ----------
    "GET /api/health": () => ({
      ok: true,
      uptimeMs: Date.now() - startedAt,
      db: store.stats(),
      replay: replayCheck(db),
      llm: llmStatus(),
    }),
  };

  function makePlan(db, body) {
    const root = body.root;
    if (!root) throw new DomainError("invalid", "缺少导出根节点");
    const g = subgraph(db, [root], {
      depth: Math.min(6, Number(body.depth || 6)),
      includeCandidates: false,
      maxNodes: 5000,
    });
    const assetMap = new Map();
    const tagsMap = new Map();
    for (const n of g.nodes) {
      const rows = db
        .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND deleted_at IS NULL ORDER BY ord`)
        .all(n.id);
      if (rows.length) {
        assetMap.set(
          n.id,
          rows.map((a) => ({
            asset_id: a.asset_id,
            role: a.role,
            ord: a.ord,
            caption: a.caption,
            filename: `${a.asset_id.slice(7, 15)}${extnameOf(a.asset_id, db)}`,
            mime: null,
          }))
        );
      }
      const tags = db
        .prepare(`SELECT tag FROM node_tags WHERE node_id = ? AND deleted_at IS NULL`)
        .all(n.id)
        .map((r) => r.tag);
      if (tags.length) tagsMap.set(n.id, tags);
    }
    return buildExportPlan(
      { root, nodes: g.nodes, edges: g.edges, assets: assetMap, tags: tagsMap },
      {
        edgeStyle: body.edgeStyle || "relative",
        split: body.split !== false,
        includeAssets: body.includeAssets !== false,
      }
    );
  }

  return api;
}

function extnameOf(assetId, db) {
  // assetId 形如 sha256:<hex>；扩展名要从 assets.mime 推出来，否则导出的是 .bin，
  // 图片在 Markdown 预览器里打不开（实测踩过，assets/*.bin 全都显示成破图）。
  const hash = String(assetId).replace(/^sha256:/, "");
  const row = db?.prepare(`SELECT mime FROM assets WHERE hash = ?`).get(hash);
  const m = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };
  return (row && m[row.mime]) || ".png";
}

/**
 * 单个摄取。主线第 1-2 步：存原始数据，然后由 agent 判断该放哪。
 *
 * 刻意不做的事：
 *   - 不在这里生成总结（那是用户在确认页勾选之后的事，见 runSummarize）
 *   - 不把 OCR 原文和总结拼在同一个 body_md 里（ADR-0009）
 *   - 不改用户给的标题（除非用户没给）
 */
/**
 * 一组条目（同一次录入）= 一条知识。
 * 为什么不是"每张图一条节点、每段文字一条节点"：用户粘截图 + 敲两句话，
 * 是在描述同一件事。拆成两个节点，用户还得自己把它们再挂到一起。
 */
function ingestGroup({ items, db, store, assetStore }) {
  const texts = items.filter((i) => i.kind === "text" && String(i.text || "").trim());
  const images = items.filter((i) => i.kind === "image" && i.data);
  if (!texts.length && !images.length) {
    throw new DomainError("invalid", "这一条里没有可识别的内容");
  }
  const parentId = items.find((i) => i.parentId ?? i.parent_id)?.parentId
    ?? items.find((i) => i.parent_id)?.parent_id ?? null;

  // 只有文字：走原来的文本路径（可以同步拿到建议，响应里就能显示"建议归入 X"）
  if (!images.length) {
    return ingestOne({ item: { ...texts[0], text: texts.map((t) => t.text).join("\n\n"), parentId }, db, store, assetStore });
  }

  // 有图片：先建节点再把图挂上去，文字作为 raw_text 的前半段
  const rawFromText = texts.map((t) => String(t.text)).join("\n\n");
  const first = images[0];
  const res = ingestOne({ item: { ...first, parentId, raw_text: rawFromText }, db, store, assetStore });
  const nodeId = res.nodeId;

  // 剩下的图挂到同一节点（supporting）
  for (const img of images.slice(1)) {
    ingestOne({ item: { ...img, nodeId, role: "supporting" }, db, store, assetStore });
  }
  return { nodeId, kind: "mixed", images: images.length, hasText: !!rawFromText, suggestion: res.suggestion || null };
}

function ingestOne({ item, db, store, assetStore }) {
  // 0) composer 可以直接指定"放到哪"：用户的意图优先于 agent 的建议
  const parentId = item.parentId ?? item.parent_id ?? null;

  // 1) 纯文本：原文进 raw_text，body_md 先用原文兜底（没总结时这就是正文）
  if (item.kind === "text") {
    const text = String(item.text || "");
    const title = String(item.title || "").trim() || guessTitle(text);
    const ev = store.apply({
      type: "node.create",
      title,
      raw_text: text,
      body_md: text,
      origin: "ai",
      actor: "ai",
      status: "inbox",
      allowDuplicate: true,
      parentId,
    });
    const nodeId = ev[0].target_id;
    // Save first. Suggestions must never hold the receive transaction open for a model request.
    if (!item.saveOnly) {
      enqueueJob(db, "advise", { nodeId }, { dedupeKey: "advice:" + nodeId });
      enqueueJob(db, "extract", { nodeId }, { dedupeKey: "extract:" + nodeId });
    }
    return { nodeId, kind: "text", suggestion: null };
  }

  // 2) 图片：内容寻址落盘 -> 建 Inbox 节点 -> 挂资产 -> 派生任务
  // 图片一律是 base64（HTTP JSON 里传输二进制没有别的干净办法）；
  // 曾经因为默认按 utf8 解码，把 base64 文本原样写进了 .png，
  // 于是 Windows OCR 报 "Parameter is not valid"（Bitmap 解码失败）。
  const isB64 = item.encoding ? item.encoding === "base64" : true;
  const buf = Buffer.from(item.data, isB64 ? "base64" : "utf8");
  const size = imageSize(buf);
  const format = detectImage(buf);
  const put = assetStore.put(buf, { ...format, ...size });

  // 登记资产也必须走 apply —— 否则 replay 时 node_assets 的外键会悬空
  store.apply({
    type: "asset.register",
    asset_id: put.id,
    hash: put.hash,
    mime: put.mime,
    bytes: put.bytes,
    width: put.width,
    height: put.height,
  });

  const nodeId = item.nodeId;
  let created = false;
  if (!nodeId) {
    const ev = store.apply({
      type: "node.create",
      title: item.title || "（待识别）手写笔记",
      raw_text: item.raw_text || "",
      body_md: item.raw_text || "",
      origin: "ai",
      actor: "ai",
      status: "inbox",
      allowDuplicate: true,
      parentId: item.parentId ?? item.parent_id ?? null,
    });
    created = true;
    const id = ev[0].target_id;
    store.apply({
      type: "asset.attach",
      node_id: id,
      asset_id: put.id,
      role: item.role || "primary",
      caption: item.caption || null,
    });
    // 派生任务入队（OCR -> 抽取建议），worker 异步跑
    if (!item.saveOnly) enqueue(db, "ocr", { nodeId: id, assetId: put.id, hash: put.hash, ext: format.ext });
    return { nodeId: id, kind: "image", deduped: put.deduped, assetId: put.id };
  }

  // 追加到已有节点（多图节点：一张图说不清的，多拍几张挂在同一条经验上）
  store.apply({
    type: "asset.attach",
    node_id: nodeId,
    asset_id: put.id,
    role: item.role || "supporting",
    caption: item.caption || null,
  });
  if (!item.saveOnly) enqueue(db, "ocr", { nodeId, assetId: put.id, hash: put.hash, ext: format.ext });
  return { nodeId, kind: "image", deduped: put.deduped, assetId: put.id, created };
}

/**
 * 把一条「未归类」记录补成侧栏能直接渲染的形状：
 * 缩略图（没有图就不给字段，UI 显示一个文字图标）、处理中、agent 建议。
 * 收件箱与未归类用的是同一个函数 —— 它们本来就是同一批数据，
 * 只是「待确认」这个页面被删掉了，改成侧栏底部的一段（用户 m02028 第 2 条）。
 */
function enrichInboxRow(db, node) {
  const n = node.id ? node : shapeNode(node);
  if (!n) return null;
  const assets = db
    .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND deleted_at IS NULL ORDER BY ord`)
    .all(n.id)
    .map((a) => ({ ...a, url: `/assets/${a.asset_id.slice(7)}` }));
  const advice = db.prepare(`SELECT * FROM node_advice WHERE node_id = ?`).get(n.id);
  let suggestion = null;
  if (advice) {
    const p = advice.parent_id
      ? db.prepare(`SELECT id, title FROM nodes WHERE id = ?`).get(advice.parent_id)
      : null;
    const r = advice.root_id
      ? db.prepare(`SELECT id, title FROM nodes WHERE id = ?`).get(advice.root_id)
      : null;
    suggestion = {
      parentId: advice.parent_id,
      parentTitle: p?.title || null,
      rootId: advice.root_id,
      rootTitle: r?.title || null,
      reason: advice.reason,
      confidence: advice.confidence,
      via: advice.via,
    };
  }
  // OCR 还没跑完的，UI 要显示"正在识别"而不是一个空白节点
  const pending = db
    .prepare(`SELECT COUNT(*) c FROM jobs WHERE status IN ('queued','running') AND payload LIKE ?`)
    .get(`%${n.id}%`).c;
  const newPending=db.prepare("SELECT count(*) c FROM processing_tasks WHERE node_id=? AND status IN ('queued','running')").get(n.id).c;
  return { node: n, assets, suggestion, processing: pending+newPending > 0, jobCount: pending+newPending };
}

/** 建议单独存表，不进 op log（理由见 schema.sql 里 node_advice 的注释） */
function saveAdvice(db, nodeId, s) {  db.prepare(
    `INSERT INTO node_advice (node_id, parent_id, root_id, reason, confidence, via, created_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(node_id) DO UPDATE SET
       parent_id=excluded.parent_id, root_id=excluded.root_id, reason=excluded.reason,
       confidence=excluded.confidence, via=excluded.via, created_at=excluded.created_at`
  ).run(nodeId, s?.parentId || null, s?.rootId || null, s?.reason || "", s?.confidence || 0, s?.via || "local", Date.now());
}

function enqueue(db, kind, payload) {
  return enqueueJob(db, kind, payload, { dedupeKey: payload.assetId + ":" + kind });
}

function detectImage(buf) {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mime: "image/png", ext: ".png" };
  if (buf.length >= 4 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return { mime: "image/jpeg", ext: ".jpg" };
  if (buf.length >= 12 && /^GIF8[79]a/.test(buf.toString("ascii", 0, 6))) return { mime: "image/gif", ext: ".gif" };
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return { mime: "image/webp", ext: ".webp" };
  if (buf.length >= 26 && buf.toString("ascii", 0, 2) === "BM") return { mime: "image/bmp", ext: ".bmp" };
  throw new DomainError("invalid_image", "请上传 PNG、JPEG、GIF、WebP 或 BMP 图片");
}

function validateCapture(items) {
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new DomainError("invalid", "请提交 1–100 段内容");
  let imageCount = 0;
  for (const it of items) {
    if (!it || !["text", "image"].includes(it.kind)) throw new DomainError("invalid", "不支持的内容类型");
    if (it.kind === "text") {
      if (typeof it.text !== "string" || !it.text.trim() || Buffer.byteLength(it.text) > 1024 * 1024) throw new DomainError("invalid", "文字不能为空，且不能超过 1MB");
    } else {
      if (++imageCount > 9) throw new DomainError("invalid", "一次最多保存 9 张图片");
      if (typeof it.data !== "string" || !it.data.length || !/^[A-Za-z0-9+/]*={0,2}$/.test(it.data) || it.data.length % 4 !== 0) throw new DomainError("invalid_image", "图片编码无效");
      const buf = Buffer.from(it.data, "base64");
      if (buf.length > 10 * 1024 * 1024) throw new DomainError("too_large", "每张图片不能超过 10MB");
      detectImage(buf);
    }
  }
}

function guessTitle(text) {
  const first = String(text || "").trim().split(/\n/)[0] || "未命名";
  return first.slice(0, 40);
}

export function startServer({ port = 0, dbPath, rootDir, staticDir, db: injectedDb, assets: injectedAssets, store: injectedStore }) {
  // 优先复用外部传入的连接与 Store：同一个 SQLite 文件不该开两条写入连接
  const db = injectedDb || openDatabase(dbPath);
  const assets = injectedAssets || new AssetStore(rootDir);
  const app = createApp({ db, rootDir, assets, staticDir, store: injectedStore });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;

      if (path.startsWith("/api/")) {
        const loopback=h=>["localhost","127.0.0.1","[::1]"].includes(h);
        const requestHost=new URL("http://"+req.headers.host).hostname;
        let originAllowed=true;
        if(req.headers.origin) {try{originAllowed=loopback(new URL(req.headers.origin).hostname);}catch{originAllowed=false;}}
        if(!loopback(requestHost)||!originAllowed)return json(res,403,{error:{code:"forbidden_origin",message:"只接受本机工作台的请求"}});
      }
      // 静态资产（图片）
      if (path.startsWith("/assets/")) {
        return serveAsset(req, res, rootDir, db, path);
      }

      // API
      const route = matchRoute(app, req.method, path);
      if (route) {
        const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : {};
        const out = await route.handler({ params: route.params, query: url.searchParams, body });
        return json(res, 200, out);
      }

      if (path.startsWith("/api/")) {
        return json(res, 404, { error: { code: "not_found", message: `未知接口 ${req.method} ${path}` } });
      }

      // 静态前端
      return serveStatic(res, staticDir, path);
    } catch (err) {
      json(res, err instanceof DomainError ? 422 : 500, {
        error: { code: err.code || err.name || "internal", message: err.message, details: err.details ?? null },
      });
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({ server, db, port: server.address().port });
    });
  });
}

function matchRoute(app, method, path) {
  const key = `${method} ${path}`;
  if (app[key]) {
    const handler = app[key];
    return { handler, params: {} };
  }
  for (const [k, handler] of Object.entries(app)) {
    const [m, pattern] = k.split(" ");
    if (m !== method) continue;
    const ps = matchPattern(pattern, path);
    if (ps) return { handler, params: ps };
  }
  return null;
}

function matchPattern(pattern, path) {
  const a = pattern.split("/");
  const b = path.split("/");
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(":")) {
      params[a[i].slice(1)] = decodeURIComponent(b[i]);
    } else if (a[i] !== b[i]) {
      return null;
    }
  }
  return params;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 130 * 1024 * 1024) {
        reject(new DomainError("too_large", "请求体过大（>130MB）"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(new DomainError("invalid_json", "请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function json(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(s),
    "cache-control": "no-store",
  });
  res.end(s);
}

function serveAsset(req, res, rootDir, db, path) {
  const hash = path.replace("/assets/", "").replace(/\.[^.]+$/, "");
  const row = db.prepare(`SELECT * FROM assets WHERE hash = ?`).get(hash);
  const store = new AssetStore(rootDir);
  const ext = row ? extFromMime(row.mime) : store.findExt(hash);
  const p = store.resolve(hash, ext);
  if (!existsSync(p)) {
    res.writeHead(404).end("not found");
    return;
  }
  const buf = readFileSync(p);
  res.writeHead(200, {
    "content-type": row?.mime || MIME[extname(p)] || "application/octet-stream",
    "content-length": buf.length,
    "cache-control": "public, max-age=31536000, immutable",
  });
  res.end(buf);
}

function extFromMime(mime) {
  const m = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };
  return m[mime] || ".bin";
}

function serveStatic(res, staticDir, path) {
  const clean = normalize(path).replace(/^([/\\])+/, "");
  const file = join(staticDir, clean || "index.html");
  if (!file.startsWith(staticDir)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  if (existsSync(file) && statSync(file).isFile()) {
    const buf = readFileSync(file);
    res.writeHead(200, {
      "content-type": MIME[extname(file)] || "application/octet-stream",
      "content-length": buf.length,
    });
    res.end(buf);
    return;
  }
  // SPA 回退
  const index = join(staticDir, "index.html");
  if (existsSync(index)) {
    const buf = readFileSync(index);
    res.writeHead(200, { "content-type": MIME[".html"], "content-length": buf.length });
    res.end(buf);
    return;
  }
  res.writeHead(404).end("not found");
}

export { MIME };
