// EventStore：唯一写入口 apply(Command) -> Vec<Event>
//
// 铁律（ADR-0003）：事件与投影在同一个事务里。任何绕过 apply 直接改表的路径都是 bug。
// 这里还实现 replay()：把全量事件重放进一个空库，用来做不变量校验。

import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClock, ulid, contentHash } from "./lib/ids.mjs";
import { reduce, project, reindexNode, refreshCaptions } from "./project.mjs";
import { DomainError } from "./lib/domain.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(HERE, "lib", "schema.sql");

export function openDatabase(path, { deviceId = "dev-local", clock } = {}) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);
  db.exec(readFileSync(SCHEMA_PATH, "utf8"));
  migrate(db);
  return db;
}

/**
 * 增量迁移。schema.sql 全是 `CREATE TABLE IF NOT EXISTS`，对已存在的库不起作用，
 * 所以加列必须在这里显式做。SQLite 没有 `ADD COLUMN IF NOT EXISTS`，
 * 只能先看 table_info。只做加列与建索引 —— 这两类操作对旧数据永远安全。
 */
function migrate(db) {
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  const nodeCols = cols("nodes");
  if (!nodeCols.has("is_folder")) db.exec("ALTER TABLE nodes ADD COLUMN is_folder INTEGER NOT NULL DEFAULT 0");
  // v2：把"原始数据"从 body_md 里拆出来（见 ADR-0009）。
  // 老库里 body_md 存的是拼了 OCR 原文的结构化文本，无从还原，
  // 所以 raw_text 初始化为空——之后第一次总结会重新写入。
  if (!nodeCols.has("raw_text")) {
    db.exec(`ALTER TABLE nodes ADD COLUMN raw_text TEXT NOT NULL DEFAULT ''`);
  }
  if (!nodeCols.has("summary_at")) {
    db.exec(`ALTER TABLE nodes ADD COLUMN summary_at INTEGER`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_nodes_summary ON nodes(summary_at) WHERE summary_at IS NOT NULL`);
  // v3：树的标记色与收藏（见 ADR-0010）。两列都可空，旧数据默认"没颜色、没收藏"，
  // 不需要回填 —— 回填反而是错的：用户从没给这些节点选过颜色。
  if (!nodeCols.has("color")) {
    db.exec(`ALTER TABLE nodes ADD COLUMN color TEXT`);
  }
  if (!nodeCols.has("starred_at")) {
    db.exec(`ALTER TABLE nodes ADD COLUMN starred_at INTEGER`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_nodes_starred ON nodes(starred_at) WHERE starred_at IS NOT NULL`);
  // v4：收藏夹（见 ADR-0011）。两张新表由 schema.sql 的 CREATE TABLE IF NOT EXISTS 建好。
  seedDefaultCollection(db);
}

/**
 * 内置「收藏」夹。它是系统行、不是用户事件，所以 created_at 必须是个常量：
 * migrate() 在 replayCheck 的内存库里也会跑一遍，若这里用 Date.now()，
 * 两个库的 collections 表第一行就永远对不上，replayCheck 会误报 row-diff。
 */
function seedDefaultCollection(db) {
  const has = db.prepare(`SELECT 1 FROM collections WHERE is_default = 1 LIMIT 1`).get();
  if (has) return;
  db.prepare(
    `INSERT INTO collections (id, parent_id, title, is_default, created_at, updated_at)
     VALUES (?, NULL, ?, 1, 0, 0)`
  ).run("col_starred", "收藏");
}

export class Store {
  constructor({ db, deviceId = "dev-local", clock }) {
    this.db = db;
    this.deviceId = deviceId;
    this.clock = clock || createClock(deviceId);
    this._ensureMeta();
  }

  _ensureMeta() {
    const get = (k) => this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(k)?.value;
    if (!get("device_id")) {
      this.db.prepare(`INSERT INTO meta (key,value) VALUES (?,?)`).run("device_id", this.deviceId);
    } else {
      this.deviceId = get("device_id");
    }
    if (!get("hash_algo")) {
      this.db.prepare(`INSERT INTO meta (key,value) VALUES (?,?)`).run("hash_algo", "sha256");
    }
    if (!get("schema_version")) {
      this.db.prepare(`INSERT INTO meta (key,value) VALUES (?,?)`).run("schema_version", "1");
    }
  }

  // ---------------- 读视图：reduce 需要的"当前状态"只读快照 ----------------
  view() {
    const db = this.db;
    const node = (id) =>
      db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) || null;
    const edge = (id) => db.prepare(`SELECT * FROM edges WHERE id = ?`).get(id) || null;
    return {
      node,
      edge,
      material: id => db.prepare('SELECT * FROM note_materials WHERE id=?').get(id) || null,
      draft: id => db.prepare('SELECT * FROM note_drafts WHERE id=?').get(id) || null,
      nodeByTitleKey: (title) => {
        const key = titleKey(title);
        const rows = db.prepare(`SELECT * FROM nodes WHERE deleted_at IS NULL`).all();
        return rows.find((r) => titleKey(r.title) === key) || null;
      },
      edgeByTriple: (s, d, rel) =>
        db.prepare(`SELECT * FROM edges WHERE src_id = ? AND dst_id = ? AND rel = ?`).get(s, d, rel) || null,
      // 树的父边：src 属于 dst（src 是子）。树的不变量是"至多一条 active 父边"。
      partOfParent: (id) =>
        db
          .prepare(
            `SELECT * FROM edges
              WHERE src_id = ? AND rel = 'part_of' AND deleted_at IS NULL AND status = 'active'
              ORDER BY created_at DESC LIMIT 1`
          )
          .get(id) || null,
      // 子树 id 集合：拖拽挂载前必须检查"新父节点不能在自己子树里"，否则把树接成环
      descendantsOf: (id) => {
        const seen = new Set([id]);
        let frontier = [id];
        const stmt = db.prepare(
          `SELECT src_id FROM edges
            WHERE dst_id = ? AND rel = 'part_of' AND deleted_at IS NULL AND status = 'active'`
        );
        while (frontier.length) {
          const next = [];
          for (const cur of frontier) {
            for (const r of stmt.all(cur)) {
              if (seen.has(r.src_id)) continue;
              seen.add(r.src_id);
              next.push(r.src_id);
            }
            if (seen.size > 5000) return seen; // 防御：超大子树直接截断
          }
          frontier = next;
        }
        return seen;
      },
      edgesTouching: (id) =>
        db.prepare(`SELECT * FROM edges WHERE (src_id = ? OR dst_id = ?)`).all(id, id),
      hasTag: (nodeId, tag) =>
        !!db.prepare(`SELECT 1 FROM node_tags WHERE node_id = ? AND tag = ? AND deleted_at IS NULL`).get(nodeId, tag),
      asset: (id) => db.prepare(`SELECT * FROM assets WHERE id = ?`).get(id) || null,
      nodeAsset: (nodeId, assetId, role) =>
        db
          .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND asset_id = ? AND role = ? AND deleted_at IS NULL`)
          .get(nodeId, assetId, role) || null,
      primaryAsset: (nodeId) =>
        db
          .prepare(`SELECT * FROM node_assets WHERE node_id = ? AND role = 'primary' AND deleted_at IS NULL`)
          .get(nodeId) || null,
      nextAssetOrd: (nodeId) => {
        const r = db
          .prepare(`SELECT COALESCE(MAX(ord), -1) + 1 AS n FROM node_assets WHERE node_id = ?`)
          .get(nodeId);
        return r ? r.n : 0;
      },
      /* ---- 收藏夹 ---- */
      collection: (id) => db.prepare(`SELECT * FROM collections WHERE id = ?`).get(id) || null,
      collectionItem: (collectionId, nodeId) =>
        db
          .prepare(
            `SELECT * FROM collection_items WHERE collection_id = ? AND node_id = ? AND deleted_at IS NULL`
          )
          .get(collectionId, nodeId) || null,
      // 移动收藏夹前要判环：目标不能在"自己的子树"里
      collectionDescendants: (id) => {
        const seen = new Set([id]);
        let frontier = [id];
        const stmt = db.prepare(`SELECT id FROM collections WHERE parent_id = ? AND deleted_at IS NULL`);
        while (frontier.length) {
          const next = [];
          for (const cur of frontier) {
            for (const r of stmt.all(cur)) {
              if (seen.has(r.id)) continue;
              seen.add(r.id);
              next.push(r.id);
            }
            if (seen.size > 5000) return seen;
          }
          frontier = next;
        }
        return seen;
      },
    };
  }

  // ---------------- 唯一写入口 ----------------
  apply(cmd) {
    return this.transaction(() => this._apply(cmd));
  }

  transaction(fn) {
    const name = "tangram_" + (this._savepoint = (this._savepoint || 0) + 1);
    this.db.exec("SAVEPOINT " + name);
    try {
      const result = fn();
      if (result && typeof result.then === "function") throw new Error("事务不能跨异步等待");
      this.db.exec("RELEASE " + name);
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK TO " + name);
      this.db.exec("RELEASE " + name);
      throw err;
    }
  }

  _apply(cmd) {
    const events = reduce(cmd, { clock: this.clock, deviceId: this.deviceId, view: this.view() });
    if (!events.length) return [];
    const before = this.lastSeq();
    {
      const insert = this.db.prepare(
        `INSERT INTO events (id, hlc, device_id, actor, kind, target_id, payload, created_at)
         VALUES (?,?,?,?,?,?,?,?)`
      );
      for (const e of events) {
        insert.run(ulid(), e.at, this.deviceId, e.actor, e.kind, e.target_id ?? null, JSON.stringify(e.payload), Date.now());
      }
      // 回读刚写入的行，让投影用的 hlc/seq/created_at 与库里完全一致
      const stored = this.db
        .prepare(`SELECT id, hlc, actor, kind, target_id, payload, seq, created_at FROM events WHERE seq > ? ORDER BY seq`)
        .all(before);
      for (const row of stored) {
        project(this.db, { ...row, payload: JSON.parse(row.payload) });
      }
      return stored.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
    }
  }

  /** 批量：同一事务内执行多条命令。任一条失败则整批回滚。 */
  applyBatch(cmds) {
    return this.transaction(() => cmds.map(c => this.apply(c)));
  }

  // ---------------- 事件读取 ----------------
  events({ sinceSeq = 0, limit = 500, targetId } = {}) {
    const rows = targetId
      ? this.db.prepare(`SELECT * FROM events WHERE seq > ? AND target_id = ? ORDER BY seq LIMIT ?`)
          .all(sinceSeq, targetId, limit)
      : this.db.prepare(`SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?`).all(sinceSeq, limit);
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }

  lastSeq() {
    return this.db.prepare(`SELECT COALESCE(MAX(seq),0) AS s FROM events`).get().s;
  }

  stats() {
    const one = (sql) => this.db.prepare(sql).get();
    return {
      nodes: one(`SELECT COUNT(*) c FROM nodes WHERE deleted_at IS NULL`).c,
      inbox: one(`SELECT COUNT(*) c FROM nodes WHERE deleted_at IS NULL AND status='inbox'`).c,
      edges: one(`SELECT COUNT(*) c FROM edges WHERE deleted_at IS NULL`).c,
      candidates: one(`SELECT COUNT(*) c FROM edges WHERE deleted_at IS NULL AND status='candidate'`).c,
      assets: one(`SELECT COUNT(*) c FROM assets`).c,
      events: one(`SELECT COUNT(*) c FROM events`).c,
      bytes: one(`SELECT COALESCE(SUM(bytes),0) s FROM assets`).s,
      device_id: this.deviceId,
      last_seq: this.lastSeq(),
    };
  }
}

/** 归一化标题 key：与 domain.titleKey 保持一致（此处重复实现避免循环 import） */
export function titleKey(t) {
  return String(t || "")
    .toLowerCase()
    .replace(/[\s\-_·。，,.]/g, "");
}

/**
 * replay 不变量测试：把 events 全量重放进一个空库，逐表比对。
 * 这是整个架构最便宜的保险（ADR-0003 §3.5）。
 */
export function replayCheck(db) {
  const events = db.prepare(`SELECT * FROM events ORDER BY seq`).all();
  const mem = new DatabaseSync(":memory:");
  mem.exec(readFileSync(SCHEMA_PATH, "utf8").replace(/PRAGMA journal_mode = WAL;/g, ""));
  // 重放库必须和实库有完全相同的列集合，否则逐表比签名时必然误报
  migrate(mem);

  mem.exec("BEGIN");
  const ins = mem.prepare(
    `INSERT INTO events (seq, id, hlc, device_id, actor, kind, target_id, payload, created_at) VALUES (?,?,?,?,?,?,?,?,?)`
  );
  for (const e of events) {
    ins.run(e.seq, e.id, e.hlc, e.device_id, e.actor, e.kind, e.target_id, e.payload, e.created_at);
  }
  mem.exec("COMMIT");

  for (const e of events) {
    project(mem, { ...e, payload: JSON.parse(e.payload) });
  }

  const diffs = [];
  for (const table of [
    "nodes",
    "edges",
    "node_tags",
    "node_redirects",
    "node_assets",
    "assets",
    "note_materials",
    "note_drafts",
    "collections",
    "collection_items",
  ]) {
    const cols = mem.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    const pick = cols.filter((c) => c !== "asset_captions"); // 投影派生列，单独比
    const sig = (row) => pick.map((c) => (row[c] === undefined ? null : row[c])).join("\u0001");
    const live = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(sig).sort();
    const replayed = mem.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(sig).sort();
    if (live.length !== replayed.length) {
      diffs.push({ table, reason: "row-count", live: live.length, replayed: replayed.length });
      continue;
    }
    for (let i = 0; i < live.length; i++) {
      if (live[i] !== replayed[i]) {
        diffs.push({ table, reason: "row-diff", index: i });
        break;
      }
    }
  }
  // FTS 是否与 nodes 对齐
  const liveFts = db.prepare(`SELECT COUNT(*) c FROM node_fts`).get().c;
  const expectFts = db.prepare(`SELECT COUNT(*) c FROM nodes WHERE deleted_at IS NULL`).get().c;
  if (liveFts !== expectFts) diffs.push({ table: "node_fts", reason: "count-mismatch", live: liveFts, expected: expectFts });

  mem.close();
  return { ok: diffs.length === 0, diffs, events: events.length };
}

/** 危险操作：用事件重建整个投影（灾难恢复 / 投影升级） */
export function rebuildProjection(db) {
  const events = db.prepare(`SELECT * FROM events ORDER BY seq`).all();
  db.exec("BEGIN");
  db.exec('PRAGMA defer_foreign_keys=ON');
  try {
    // node_advice 不是投影，但它是 nodes 的外键子表：
    // 不先清掉，DELETE FROM nodes 会撞 FK。（建议是可重算的，丢掉没有损失）
    for (const t of [
      "node_fts",
      "note_materials",
      "note_drafts",
      "node_assets",
      "node_redirects",
      "node_tags",
      "node_advice",
      "collection_items",
      "collections",
      "edges",
      "nodes",
    ]) {
      db.exec(`DELETE FROM ${t}`);
    }
    // 内置「收藏」夹不是事件产物，清表后要重新种回去，否则 UI 的"收藏"根节点就没了
    seedDefaultCollection(db);
    for (const e of events) project(db, { ...e, payload: JSON.parse(e.payload) });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return events.length;
}

export { DomainError, reindexNode, refreshCaptions, contentHash };
