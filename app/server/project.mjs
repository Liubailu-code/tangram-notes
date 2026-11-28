// reduce：Command -> Vec<Event> 的纯函数层
//
// 关键约束（ADR-0003）：这里不许读数据库、不许看时钟以外的时间、不许有副作用。
// 需要知道"当前状态"的地方，一律由调用方传入一个只读快照 readView。
// 这样命令语义可以完全脱离 SQLite 单测。

import { ulid } from "./lib/ids.mjs";
import {
  validateNodeDraft,
  validateEdgeDraft,
  validateCaption,
  DomainError,
  isValidRel,
  isValidColor,
  NODE_COLOR_KEYS,
} from "./lib/domain.mjs";

/**
 * @param {object} cmd  {type, ...}
 * @param {object} ctx  {clock, deviceId, view}
 *   view: {
 *     node(id), edge(id), nodeByTitleKey(key),
 *     edgesTouching(nodeId), assetsOf(nodeId),
 *   }
 * @returns {Array<{kind, target_id, payload, actor, confidence}>}
 */
export function reduce(cmd, ctx) {
  const { clock, view } = ctx;
  const actor = cmd.actor || "user";
  const ev = (kind, target_id, payload) => ({
    kind,
    target_id,
    payload,
    actor,
    at: clock.tick(),
  });

  switch (cmd.type) {
    case "material.record": {
      const node=mustNode(view,cmd.nodeId);
      if(node.deleted_at || node.status==='archived')throw new DomainError('invalid','笔记已删除或归档');
      if(view.material(cmd.id))return [];
      if(!cmd.id || !['ocr','transcript','source','video','visual'].includes(cmd.kind) || typeof cmd.text!=='string' || cmd.text.length>1500000)throw new DomainError('invalid','材料格式无效');
      return [ev('material.recorded',cmd.nodeId,{id:cmd.id,kind:cmd.kind,text:cmd.text,metadata:cmd.metadata||{},engine:cmd.engine||null})];
    }
    case "draft.record": {
      const node=mustNode(view,cmd.nodeId);
      if(node.deleted_at || node.status==='archived')throw new DomainError('invalid','笔记已删除或归档');
      if(view.draft(cmd.id))return [];
      if(!cmd.id || !String(cmd.body_md||'').trim() || !cmd.base_hash)throw new DomainError('invalid','草稿格式无效');
      return [ev('draft.recorded',cmd.nodeId,{id:cmd.id,title:String(cmd.title||node.title),body_md:cmd.body_md,base_hash:cmd.base_hash})];
    }
    // ---------------- 节点 ----------------
    case "node.create": {
      const draft = validateNodeDraft(cmd);
      const existing = view.nodeByTitleKey(cmd.title);
      if (existing && cmd.allowDuplicate !== true) {
        throw new DomainError("duplicate_title", `已存在同名节点：${existing.title}`, {
          node_id: existing.id,
        });
      }
      const id = cmd.id || ulid();
      const events = [
        ev("node.created", id, {
          id,
          ...draft,
          // AI 产出的节点一律先入 Inbox，即使调用方说 active
          status: cmd.origin === "ai" ? "inbox" : draft.status,
        }),
      ];
      // 直接建在某个节点下面（拖拽新建、"在此处添加子节点"都走这条）
      if (cmd.parentId) {
        mustNode(view, cmd.parentId);
        const eid = ulid();
        events.push(
          ev("edge.created", eid, {
            id: eid,
            src_id: id,
            dst_id: String(cmd.parentId),
            rel: "part_of",
            directed: 1,
            weight: 1,
            status: "active",
            origin: "human",
            confidence: null,
          })
        );
      }
      return events;
    }

    /**
     * 树上挪位置：把节点挂到另一个父节点下（parentId=null 表示摘下来变成一棵新树）。
     * 这是树结构唯一的写入口 —— 前端拖拽最终落到这一条命令，
     * 环检测在这里做，前端只是提前给个提示，不能作为信任边界。
     */
    case "node.move": {
      const cur = mustNode(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "节点已删除，无法移动");
      const parentId = cmd.parentId ? String(cmd.parentId) : null;
      const current = view.partOfParent(cmd.id);

      if (parentId === null) {
        if (!current) return [];
        return [ev("edge.deleted", current.id, { reason: "detach" })];
      }

      if (parentId === cmd.id) throw new DomainError("invalid", "不能把节点挂到自己下面");
      const parent = mustNode(view, parentId);
      if (parent.deleted_at) throw new DomainError("invalid", "目标节点已删除");

      // 环检测：新父节点不能落在自己的子树里
      if (view.descendantsOf(cmd.id).has(parentId)) {
        throw new DomainError("would_cycle", "不能挂到自己的子孙节点下面", { parent_id: parentId });
      }
      if (current && current.dst_id === parentId) return [];

      const events = [];
      if (current) events.push(ev("edge.deleted", current.id, { reason: "remounted" }));

      // edges 表的 UNIQUE(src,dst,rel) 也覆盖软删的行，所以不能重复 INSERT，
      // 只能把已有行复活或确认（实测：直接 INSERT 会 duplicate edge）
      const existing = view.edgeByTriple(cmd.id, parentId, "part_of");
      if (existing && !existing.deleted_at) {
        if (existing.status !== "active") {
          events.push(ev("edge.updated", existing.id, { fields: { status: "active" } }));
        }
      } else if (existing && existing.deleted_at) {
        events.push(ev("edge.restored", existing.id, {}));
      } else {
        const id = ulid();
        events.push(
          ev("edge.created", id, {
            id,
            src_id: cmd.id,
            dst_id: parentId,
            rel: "part_of",
            directed: 1,
            weight: 1,
            status: "active",
            origin: cmd.origin || "human",
            confidence: null,
          })
        );
      }
      return events;
    }

    /**
     * 给树/节点上色。颜色只影响渲染，但它是用户意图，所以进 op log 而不是伴随表：
     * 换一台机器同步下来，颜色得还在。
     * 只有根和一级子节点会被显式上色，更深的从父级继承（继承不落库）。
     */
    case "node.color": {
      const cur = mustNode(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "节点已删除");
      const next = cmd.color == null || cmd.color === "" ? null : String(cmd.color);
      if (!isValidColor(next)) {
        throw new DomainError("invalid", `未知标记色：${cmd.color}`, { allowed: NODE_COLOR_KEYS });
      }
      if ((cur.color || null) === next) return [];
      return [ev("node.recolored", cmd.id, { color: next })];
    }

    /**
     * 收藏 / 取消收藏。收藏是"我要常回来"的意图，属于事实，进 op log。
     * （归类建议相反：那是系统当时的猜测，进 op log 会让重放复现一堆过时的猜测。）
     */
    case "node.star": {
      const cur = mustNode(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "节点已删除");
      const want = cmd.starred !== false;
      if (!!cur.starred_at === want) return [];
      return [ev("node.starred", cmd.id, { starred: want })];
    }

    /* ---------------- 收藏夹 ----------------
     *
     * 收藏夹与知识树是两套结构，别混：
     *   知识树用 part_of 边，一个节点只能有一个父，树是"这条知识属于哪个领域"。
     *   收藏夹用 collections.parent_id，可以有嵌套、同一条笔记能放进多个夹子，
     *   夹子是"我把哪几页折了角"，删夹子不影响笔记。
     *
     * 内置的那个「收藏」夹（is_default=1）不存 collection_items，
     * 它直接读 nodes.starred_at —— 星标本来就是一等字段，再抄一份进 items
     * 就会出现"取消了星标但夹子里还在"的双写不一致。
     */
    case "collection.create": {
      const title = String(cmd.title || "").trim();
      if (!title) throw new DomainError("invalid", "收藏夹名字不能为空");
      if (title.length > 120) throw new DomainError("invalid", "收藏夹名字太长");
      const parentId = cmd.parentId ?? null;
      if (parentId) {
        const p = view.collection(parentId);
        if (!p || p.deleted_at) throw new DomainError("not_found", "父收藏夹不存在");
      }
      const id = cmd.id || ulid();
      return [ev("collection.created", id, { id, parent_id: parentId, title })];
    }

    case "collection.rename": {
      const cur = mustCollection(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "收藏夹已删除");
      if (cur.is_default) throw new DomainError("invalid", "内置收藏夹不能改名");
      const title = String(cmd.title || "").trim();
      if (!title) throw new DomainError("invalid", "收藏夹名字不能为空");
      if (title === cur.title) return [];
      return [ev("collection.renamed", cmd.id, { title })];
    }

    /** 移动收藏夹。parentId=null 表示挪到最外层。 */
    case "collection.move": {
      const cur = mustCollection(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "收藏夹已删除");
      if (cur.is_default) throw new DomainError("invalid", "内置收藏夹不能移动");
      const parentId = cmd.parentId ?? null;
      if (parentId === cmd.id) throw new DomainError("would_cycle", "不能把收藏夹放进它自己里面");
      if (parentId) {
        const p = view.collection(parentId);
        if (!p || p.deleted_at) throw new DomainError("not_found", "父收藏夹不存在");
        // 环检测：目标不能在自己子树里
        if (view.collectionDescendants(cmd.id).has(parentId)) {
          throw new DomainError("would_cycle", "不能把收藏夹放进它自己的子夹子里面", { parent_id: parentId });
        }
      }
      if ((cur.parent_id || null) === parentId) return [];
      return [ev("collection.moved", cmd.id, { parent_id: parentId })];
    }

    /** 删收藏夹只删夹子本身（含其子夹子），不删里面的笔记。 */
    case "collection.delete": {
      const cur = mustCollection(view, cmd.id);
      if (cur.deleted_at) return [];
      if (cur.is_default) throw new DomainError("invalid", "内置收藏夹不能删除");
      return [ev("collection.deleted", cmd.id, {})];
    }

    case "collection.addItem": {
      const col = mustCollection(view, cmd.collectionId);
      if (col.deleted_at) throw new DomainError("invalid", "收藏夹已删除");
      if (col.is_default) throw new DomainError("invalid", "内置收藏夹请用星标");
      const node = mustNode(view, cmd.nodeId);
      if (node.deleted_at) throw new DomainError("invalid", "节点已删除");
      if (view.collectionItem(cmd.collectionId, cmd.nodeId)) return [];
      return [ev("collection.item.added", cmd.nodeId, { collection_id: cmd.collectionId, node_id: cmd.nodeId })];
    }

    case "collection.removeItem": {
      mustCollection(view, cmd.collectionId);
      if (!view.collectionItem(cmd.collectionId, cmd.nodeId)) return [];
      return [
        ev("collection.item.removed", cmd.nodeId, { collection_id: cmd.collectionId, node_id: cmd.nodeId }),
      ];
    }

    case "node.update": {
      const cur = mustNode(view, cmd.id);
      const fields = {};
      if (cmd.title !== undefined) {
        const t = String(cmd.title).trim();
        if (!t) throw new DomainError("invalid", "标题不能为空");
        if (t !== cur.title) fields.title = t;
      }
      if (cmd.body_md !== undefined && cmd.body_md !== cur.body_md) {
        fields.body_md = String(cmd.body_md);
      }
      if (cmd.level !== undefined && Number(cmd.level) !== cur.level) {
        if (![0, 1, 2].includes(Number(cmd.level))) {
          throw new DomainError("invalid", `未知层级：${cmd.level}`);
        }
        fields.level = Number(cmd.level);
      }
      if (cmd.status !== undefined && cmd.status !== cur.status) {
        if (!["inbox", "active", "archived"].includes(cmd.status)) {
          throw new DomainError("invalid", `未知状态：${cmd.status}`);
        }
        fields.status = cmd.status;
      }
      if (cmd.kind !== undefined && cmd.kind !== cur.kind) fields.kind = cmd.kind;
      // raw_text 只允许"追加"，不允许改写。
      // 原文是证据：多张图 OCR 会依次追加，重跑总结不会动它，
      // 任何人都不能把用户拍的东西悄悄换掉（连 AI 也不行）。
      if (cmd.raw_text !== undefined) {
        const rt = String(cmd.raw_text);
        const curRaw = String(cur.raw_text || "");
        if (rt && rt !== curRaw && rt.startsWith(curRaw)) fields.raw_text = rt;
      }
      if (!Object.keys(fields).length) return [];
      return [ev("node.updated", cmd.id, { fields })];
    }

    /**
     * 写入 AI 总结。这是 body_md 的第二种来源：
     *   node.created / node.updated  → 人写的（或原文兜底）
     *   node.summarized              → 模型生成的
     * 分成两个事件是为了让"这段 Markdown 是谁写的"在事件流里可区分——
     * 用户改过的总结不该在下次自动总结时被静默覆盖，重放时也能还原。
     */
    case "node.summarize": {
      const cur = mustNode(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "节点已删除");
      const md = String(cmd.summary_md ?? "").trim();
      if (!md) throw new DomainError("invalid", "总结内容为空");
      if (md === cur.body_md && cur.summary_at) return [];
      return [ev("node.summarized", cmd.id, { summary_md: md, model: cmd.model || null })];
    }

    case "node.delete": {
      const cur = mustNode(view, cmd.id);
      if (cur.deleted_at) return [];
      return [ev("node.deleted", cmd.id, {})];
    }

    case "node.restore": {
      const cur = mustNode(view, cmd.id);
      if (!cur.deleted_at) return [];
      return [ev("node.restored", cmd.id, {})];
    }

    /** 合并是一等操作：redirect，永不物理删点（ADR-0004） */
    case "node.merge": {
      const keep = mustNode(view, cmd.keepId);
      const ids = [...new Set(cmd.mergeIds || [])].filter((x) => x !== keep.id);
      if (!ids.length) throw new DomainError("invalid", "没有需要合并的节点");
      for (const id of ids) mustNode(view, id);
      // 策略：keep 的字段优先；merge 来的空字段可以补充
      const strategy = cmd.strategy || "keep-wins";
      return [
        ev("node.merged", keep.id, {
          keep_id: keep.id,
          merged_ids: ids,
          strategy,
        }),
      ];
    }

    // ---------------- 边 ----------------
    case "edge.create": {
      const draft = validateEdgeDraft(cmd);
      mustNode(view, draft.src_id);
      mustNode(view, draft.dst_id);
      const dup = view.edgeByTriple(draft.src_id, draft.dst_id, draft.rel);
      if (dup && !dup.deleted_at) {
        throw new DomainError("duplicate_edge", "这条边已经存在", { edge_id: dup.id });
      }
      const id = cmd.id || ulid();
      return [ev("edge.created", id, { id, ...draft })];
    }

    /** 确认候选边：candidate -> active。唯一能让边生效的路径。 */
    case "edge.confirm": {
      const cur = mustEdge(view, cmd.id);
      if (cur.deleted_at) throw new DomainError("invalid", "边已删除");
      if (cur.status === "active") return [];
      return [ev("edge.updated", cmd.id, { fields: { status: "active" } })];
    }

    case "edge.reject": {
      const cur = mustEdge(view, cmd.id);
      if (cur.deleted_at) return [];
      return [ev("edge.deleted", cmd.id, { reason: "rejected" })];
    }

    case "edge.update": {
      const cur = mustEdge(view, cmd.id);
      const fields = {};
      if (cmd.rel !== undefined && cmd.rel !== cur.rel) {
        if (!isValidRel(cmd.rel)) {
          throw new DomainError("invalid_rel", `关系类型不在受控词表内：${cmd.rel}`);
        }
        fields.rel = cmd.rel;
      }
      if (cmd.weight !== undefined) fields.weight = Number(cmd.weight);
      if (!Object.keys(fields).length) return [];
      return [ev("edge.updated", cmd.id, { fields })];
    }

    case "edge.delete": {
      const cur = mustEdge(view, cmd.id);
      if (cur.deleted_at) return [];
      return [ev("edge.deleted", cmd.id, {})];
    }

    // ---------------- 标签 ----------------
    case "tag.add": {
      mustNode(view, cmd.node_id);
      const tag = String(cmd.tag || "").trim();
      if (!tag) throw new DomainError("invalid", "标签不能为空");
      if (view.hasTag(cmd.node_id, tag)) return [];
      return [ev("tag.added", cmd.node_id, { tag })];
    }
    case "tag.remove": {
      mustNode(view, cmd.node_id);
      if (!view.hasTag(cmd.node_id, cmd.tag)) return [];
      return [ev("tag.removed", cmd.node_id, { tag: cmd.tag })];
    }

    // ---------------- 资产 ----------------
    /**
     * 资产登记也必须走事件。曾经直接在 ingest 里 INSERT INTO assets，
     * 结果 replay 时 node_assets 的外键指向一个不存在的资产 ——
     * 这正是「绕过 apply 写表」会立刻付出的代价（ADR-0003 的铁律）。
     */
    case "asset.register": {
      const existing = view.asset(cmd.asset_id);
      if (existing) return []; // 内容寻址：同一份字节只登记一次
      const hash = String(cmd.hash || "");
      if (!hash) throw new DomainError("invalid", "缺少内容哈希");
      return [
        ev("asset.registered", null, {
          id: cmd.asset_id,
          hash,
          mime: cmd.mime || "application/octet-stream",
          bytes: Number(cmd.bytes || 0),
          width: cmd.width ?? null,
          height: cmd.height ?? null,
        }),
      ];
    }

    case "asset.attach": {
      mustNode(view, cmd.node_id);
      const asset = view.asset(cmd.asset_id);
      if (!asset) throw new DomainError("invalid", "资产不存在");
      const role = cmd.role || "supporting";
      if (!["primary", "supporting", "thumb", "ocr_pre"].includes(role)) {
        throw new DomainError("invalid", `未知资产角色：${role}`);
      }
      if (role === "primary" && view.primaryAsset(cmd.node_id)) {
        throw new DomainError("primary_exists", "该节点已有主图，请先取消或改用 supporting");
      }
      return [
        ev("asset.attached", cmd.node_id, {
          asset_id: cmd.asset_id,
          role,
          ord: view.nextAssetOrd(cmd.node_id),
          caption: validateCaption(cmd.caption),
        }),
      ];
    }

    case "asset.detach": {
      mustNode(view, cmd.node_id);
      if (!view.nodeAsset(cmd.node_id, cmd.asset_id, cmd.role)) {
        throw new DomainError("invalid", "该图片未挂在节点上");
      }
      return [ev("asset.detached", cmd.node_id, { asset_id: cmd.asset_id, role: cmd.role })];
    }

    case "asset.annotate": {
      mustNode(view, cmd.node_id);
      const cur = view.nodeAsset(cmd.node_id, cmd.asset_id, cmd.role);
      if (!cur) throw new DomainError("invalid", "该图片未挂在节点上");
      return [
        ev("asset.annotated", cmd.node_id, {
          asset_id: cmd.asset_id,
          role: cmd.role,
          fields: { caption: validateCaption(cmd.caption) },
        }),
      ];
    }

    case "asset.reorder": {
      mustNode(view, cmd.node_id);
      const order = (cmd.order || []).map(String);
      return [ev("asset.reordered", cmd.node_id, { order })];
    }

    // ---------------- Inbox ----------------
    case "inbox.accept": {
      const cur = mustNode(view, cmd.node_id);
      if (cur.status === "active") return [];
      const events = [ev("inbox.accepted", cmd.node_id, { node_id: cmd.node_id })];
      const fields = { status: "active" };
      if (cmd.title !== undefined && cmd.title !== cur.title) {
        const t = String(cmd.title).trim();
        if (!t) throw new DomainError("invalid", "标题不能为空");
        fields.title = t;
      }
      if (cmd.body_md !== undefined && cmd.body_md !== cur.body_md) {
        fields.body_md = String(cmd.body_md);
      }
      if (cmd.level !== undefined && Number(cmd.level) !== cur.level) {
        fields.level = Number(cmd.level);
      }
      // 接受时同时确认勾选的候选边
      for (const edgeId of cmd.confirmEdges || []) {
        const e = view.edge(edgeId);
        if (e && !e.deleted_at && e.status !== "active") {
          events.push(ev("edge.updated", edgeId, { fields: { status: "active" } }));
        }
      }
      events.unshift(ev("node.updated", cmd.node_id, { fields }));
      return events;
    }

    case "inbox.reject": {
      const cur = mustNode(view, cmd.node_id);
      if (cur.status === "archived") return [];
      const events = [ev("node.updated", cmd.node_id, { fields: { status: "archived" } })];
      for (const edgeId of cmd.rejectEdges || []) {
        const e = view.edge(edgeId);
        if (e && !e.deleted_at && e.status === "candidate") {
          events.push(ev("edge.deleted", edgeId, { reason: "rejected" }));
        }
      }
      // 拒绝 AI 产出的节点时，把它身上的候选边一并清掉，避免孤儿候选
      for (const e of view.edgesTouching(cur.id)) {
        if (e.status === "candidate" && !e.deleted_at) {
          events.push(ev("edge.deleted", e.id, { reason: "orphan" }));
        }
      }
      return events;
    }

    default:
      throw new DomainError("unknown_command", `未知命令：${cmd.type}`);
  }
}

function mustNode(view, id) {
  const n = view.node(id);
  if (!n) throw new DomainError("not_found", `节点不存在：${id}`);
  return n;
}

function mustEdge(view, id) {
  const e = view.edge(id);
  if (!e) throw new DomainError("not_found", `边不存在：${id}`);
  return e;
}

function mustCollection(view, id) {
  const c = view.collection(id);
  if (!c) throw new DomainError("not_found", `收藏夹不存在：${id}`);
  return c;
}

/**
 * project：单条事件 -> 对投影表的写入。由 store 在同一个事务里调用。
 * 与 reduce 一样，这里只管"这条事件意味着表怎么变"，不做校验（校验在 reduce）。
 */
export function project(db, e) {
  // 投影必须是事件的纯函数：时间戳只能来自事件本身，
  // 否则 replay 出来的库与实库在 created_at/deleted_at 上永远对不上（实测踩过）。
  const now = e.created_at ?? Date.now();
  const p = e.payload;
  switch (e.kind) {
    case 'material.recorded':
      db.prepare('INSERT INTO note_materials(id,node_id,kind,text,metadata,engine,created_at) VALUES(?,?,?,?,?,?,?)').run(p.id,e.target_id,p.kind,p.text,JSON.stringify(p.metadata),p.engine,now);
      reindexNode(db,e.target_id);
      return;
    case 'draft.recorded':
      db.prepare('INSERT INTO note_drafts(id,node_id,title,body_md,base_hash,created_at) VALUES(?,?,?,?,?,?)').run(p.id,e.target_id,p.title,p.body_md,p.base_hash,now);
      return;
    case "node.created": {
      db.prepare(
        `INSERT INTO nodes (id, is_folder, kind, level, title, body_md, raw_text, asset_captions, color, status, origin, confidence, hlc, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        p.id, p.is_folder ? 1 : 0, p.kind, p.level, p.title, p.body_md, p.raw_text || "", "", p.color || null, p.status, p.origin,
        p.confidence, e.hlc, now, now
      );
      reindexNode(db, p.id);
      return;
    }
    case "node.updated": {
      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(p.fields)) {
        if (!["title", "body_md", "raw_text", "level", "status", "kind"].includes(k)) continue;
        sets.push(`${k} = ?`);
        vals.push(v);
      }
      if (!sets.length) return;
      vals.push(e.hlc, now, e.target_id);
      db.prepare(`UPDATE nodes SET ${sets.join(", ")}, hlc = ?, updated_at = ? WHERE id = ?`).run(...vals);
      reindexNode(db, e.target_id);
      return;
    }
    // AI 总结落库：body_md 换成总结，summary_at 打上时间戳。
    // 原文（raw_text）与资产一概不动 —— 这就是"总结与原始数据分开存储"。
    case "node.summarized":
      db.prepare(`UPDATE nodes SET body_md = ?, summary_at = ?, hlc = ?, updated_at = ? WHERE id = ?`)
        .run(p.summary_md, now, e.hlc, now, e.target_id);
      reindexNode(db, e.target_id);
      return;
    // 颜色与收藏都不影响 FTS，也不改 updated_at：
    // 它们不该把一条老笔记的"最后修改时间"顶到今天（那会让"最近"列表失真）。
    case "node.recolored":
      db.prepare(`UPDATE nodes SET color = ?, hlc = ? WHERE id = ?`).run(p.color || null, e.hlc, e.target_id);
      return;
    case "node.starred":
      db.prepare(`UPDATE nodes SET starred_at = ?, hlc = ? WHERE id = ?`)
        .run(p.starred === false ? null : now, e.hlc, e.target_id);
      return;
    /* ---- 收藏夹 ---- */
    case "collection.created":
      db.prepare(
        `INSERT INTO collections (id, parent_id, title, is_default, created_at, updated_at)
         VALUES (?,?,?,0,?,?)`
      ).run(p.id, p.parent_id ?? null, p.title, now, now);
      return;
    case "collection.renamed":
      db.prepare(`UPDATE collections SET title = ?, updated_at = ? WHERE id = ?`).run(p.title, now, e.target_id);
      return;
    case "collection.moved":
      db.prepare(`UPDATE collections SET parent_id = ?, updated_at = ? WHERE id = ?`)
        .run(p.parent_id ?? null, now, e.target_id);
      return;
    /**
     * 删夹子要连带删子夹子（夹子里的笔记不动）。
     * 用一条事件、在投影里递归，而不是 reduce 里展开成 N 条：
     * "删掉这棵夹子树"对用户是一个动作，事件日志里也该是一条。
     */
    case "collection.deleted": {
      const ids = [e.target_id];
      for (let i = 0; i < ids.length; i++) {
        const kids = db
          .prepare(`SELECT id FROM collections WHERE parent_id = ? AND deleted_at IS NULL`)
          .all(ids[i]);
        for (const k of kids) ids.push(k.id);
        if (ids.length > 5000) break;
      }
      const delCol = db.prepare(`UPDATE collections SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`);
      const delItem = db.prepare(`UPDATE collection_items SET deleted_at = ? WHERE collection_id = ? AND deleted_at IS NULL`);
      for (const id of ids) {
        delItem.run(now, id);
        delCol.run(now, now, id);
      }
      return;
    }
    case "collection.item.added":
      db.prepare(
        `INSERT OR REPLACE INTO collection_items (collection_id, node_id, created_at, deleted_at)
         VALUES (?,?,?,NULL)`
      ).run(p.collection_id, p.node_id, now);
      return;
    case "collection.item.removed":
      db.prepare(
        `UPDATE collection_items SET deleted_at = ? WHERE collection_id = ? AND node_id = ? AND deleted_at IS NULL`
      ).run(now, p.collection_id, p.node_id);
      return;
    case "node.deleted":
      db.prepare(`UPDATE nodes SET deleted_at = ?, hlc = ? WHERE id = ?`).run(now, e.hlc, e.target_id);
      removeFromIndex(db, e.target_id);
      return;
    case "node.restored":
      db.prepare(`UPDATE nodes SET deleted_at = NULL, hlc = ? WHERE id = ?`).run(e.hlc, e.target_id);
      reindexNode(db, e.target_id);
      return;
    case "node.merged": {
      for (const id of p.merged_ids) {
        db.prepare(`INSERT OR REPLACE INTO node_redirects (from_id, to_id, hlc) VALUES (?,?,?)`)
          .run(id, p.keep_id, e.hlc);
        db.prepare(`UPDATE nodes SET status = 'archived', deleted_at = ?, hlc = ? WHERE id = ?`)
          .run(now, e.hlc, id);
        // 重连边：把所有指向被合并节点的边改指 keep
        reconcileEdges(db, id, p.keep_id, e.hlc, now);
        // 迁移标签与资产
        db.prepare(`UPDATE OR IGNORE node_tags SET node_id = ? WHERE node_id = ?`).run(p.keep_id, id);
        db.prepare(`DELETE FROM node_tags WHERE node_id = ?`).run(id);
        // 资产：先降级被合并节点上的 primary，避免与 keep 的主图撞唯一索引
        db.prepare(`UPDATE node_assets SET role = 'supporting' WHERE node_id = ? AND role = 'primary'`).run(id);
        db.prepare(`UPDATE OR IGNORE node_assets SET node_id = ? WHERE node_id = ?`).run(p.keep_id, id);
        db.prepare(`DELETE FROM node_assets WHERE node_id = ?`).run(id);
        removeFromIndex(db, id);
      }
      refreshCaptions(db, p.keep_id);
      reindexNode(db, p.keep_id);
      return;
    }
    case "edge.created":
      db.prepare(
        `INSERT INTO edges (id, src_id, dst_id, rel, directed, weight, status, origin, confidence, hlc, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        p.id, p.src_id, p.dst_id, p.rel, p.directed, p.weight, p.status, p.origin,
        p.confidence, e.hlc, now
      );
      return;
    case "edge.updated": {
      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(p.fields)) {
        if (!["rel", "weight", "status"].includes(k)) continue;
        sets.push(`${k} = ?`);
        vals.push(v);
      }
      if (!sets.length) return;
      vals.push(e.hlc, e.target_id);
      db.prepare(`UPDATE edges SET ${sets.join(", ")}, hlc = ? WHERE id = ?`).run(...vals);
      return;
    }
    case "edge.deleted":
      db.prepare(`UPDATE edges SET deleted_at = ?, hlc = ? WHERE id = ?`).run(now, e.hlc, e.target_id);
      return;
    // 复活一条被软删的边（拖拽回原位置时复用已有行，避开 UNIQUE(src,dst,rel)）
    case "edge.restored":
      db.prepare(`UPDATE edges SET deleted_at = NULL, status = 'active', hlc = ? WHERE id = ?`)
        .run(e.hlc, e.target_id);
      return;
    case "tag.added":
      db.prepare(`INSERT OR REPLACE INTO node_tags (node_id, tag, hlc, deleted_at) VALUES (?,?,?,NULL)`)
        .run(e.target_id, p.tag, e.hlc);
      return;
    case "tag.removed":
      db.prepare(`UPDATE node_tags SET deleted_at = ?, hlc = ? WHERE node_id = ? AND tag = ?`)
        .run(now, e.hlc, e.target_id, p.tag);
      return;
    case "asset.registered":
      db.prepare(
        `INSERT OR REPLACE INTO assets (id, hash, mime, bytes, width, height, created_at)
         VALUES (?,?,?,?,?,?,?)`
      ).run(p.id, p.hash, p.mime, p.bytes, p.width, p.height, now);
      return;
    case "asset.attached":
      db.prepare(
        `INSERT OR REPLACE INTO node_assets (node_id, asset_id, role, ord, caption, hlc, deleted_at)
         VALUES (?,?,?,?,?,?,NULL)`
      ).run(e.target_id, p.asset_id, p.role, p.ord, p.caption ?? null, e.hlc);
      refreshCaptions(db, e.target_id);
      return;
    case "asset.detached":
      db.prepare(
        `UPDATE node_assets SET deleted_at = ?, hlc = ? WHERE node_id = ? AND asset_id = ? AND role = ?`
      ).run(now, e.hlc, e.target_id, p.asset_id, p.role);
      refreshCaptions(db, e.target_id);
      return;
    case "asset.annotated":
      db.prepare(
        `UPDATE node_assets SET caption = ?, hlc = ? WHERE node_id = ? AND asset_id = ? AND role = ?`
      ).run(p.fields.caption ?? null, e.hlc, e.target_id, p.asset_id, p.role);
      refreshCaptions(db, e.target_id);
      return;
    case "asset.reordered": {
      const order = p.order || [];
      const upd = db.prepare(
        `UPDATE node_assets SET ord = ?, hlc = ? WHERE node_id = ? AND asset_id = ? AND deleted_at IS NULL`
      );
      order.forEach((assetId, i) => upd.run(i, e.hlc, e.target_id, assetId));
      refreshCaptions(db, e.target_id);
      return;
    }
    // 这两类只用于记账/审计，投影上已经由别的字段体现
    case "inbox.accepted":
    case "inbox.rejected":
      return;
    default:
      return;
  }
}

function reconcileEdges(db, fromId, toId, hlc, now) {
  const rows = db.prepare(`SELECT * FROM edges WHERE (src_id = ? OR dst_id = ?) AND deleted_at IS NULL`)
    .all(fromId, fromId);
  for (const r of rows) {
    const src = r.src_id === fromId ? toId : r.src_id;
    const dst = r.dst_id === fromId ? toId : r.dst_id;
    if (src === dst) {
      db.prepare(`UPDATE edges SET deleted_at = ? WHERE id = ?`).run(now, r.id);
      continue;
    }
    let [s, d] = [src, dst];
    if (!r.directed && s > d) [s, d] = [d, s];
    const clash = db
      .prepare(`SELECT id FROM edges WHERE src_id = ? AND dst_id = ? AND rel = ? AND id <> ?`)
      .get(s, d, r.rel, r.id);
    if (clash) {
      db.prepare(`UPDATE edges SET deleted_at = ? WHERE id = ?`).run(now, r.id);
    } else {
      db.prepare(`UPDATE edges SET src_id = ?, dst_id = ?, hlc = ? WHERE id = ?`).run(s, d, hlc, r.id);
    }
  }
}

/** 把该节点所有图注拼进 nodes.asset_captions 并重建它的 FTS 行 */
export function refreshCaptions(db, nodeId) {
  const rows = db
    .prepare(`SELECT caption FROM node_assets WHERE node_id = ? AND deleted_at IS NULL AND caption IS NOT NULL ORDER BY ord`)
    .all(nodeId);
  const joined = rows.map((r) => r.caption).filter(Boolean).join(" ");
  db.prepare(`UPDATE nodes SET asset_captions = ? WHERE id = ?`).run(joined, nodeId);
  reindexNode(db, nodeId);
}

/** FTS 行重建。中文在此处切分成单字（见 lib/fts.mjs 的实测结论）。 */
export function reindexNode(db, nodeId) {
  // 原文也要进索引：用户搜的可能正是 OCR 出来的原话，而不是被总结改写过的句子
  const n = db.prepare(`SELECT id, title, body_md, raw_text, asset_captions, deleted_at FROM nodes WHERE id = ?`).get(nodeId);
  removeFromIndex(db, nodeId);
  if (!n || n.deleted_at) return;
  db.prepare(`INSERT INTO node_fts (node_id, title, body, captions) VALUES (?,?,?,?)`).run(
    n.id,
    segment(n.title),
    segment(`${n.body_md || ""}`),
    segment(n.asset_captions)
  );
  // raw_text 单独追加到 body 列里会有重复风险（body 可能就等于 raw），
  // 所以只在两者不同的时候把原文补进去，保证「搜原文也能搜到」。
  if (n.raw_text && n.raw_text !== n.body_md) {
    db.prepare(`UPDATE node_fts SET body = body || ' ' || ? WHERE node_id = ?`).run(
      segment(n.raw_text),
      nodeId
    );
  }
  const materialText=db.prepare('SELECT text FROM note_materials WHERE node_id=? ORDER BY created_at,id').all(nodeId).map(row=>row.text).join('\n');
  if(materialText)db.prepare("UPDATE node_fts SET body=body||' '||? WHERE node_id=?").run(segment(materialText),nodeId);
}

function removeFromIndex(db, nodeId) {
  db.prepare(`DELETE FROM node_fts WHERE node_id = ?`).run(nodeId);
}

// 延迟引入避免循环依赖
import { segmentForIndex as segment } from "./lib/fts.mjs";
