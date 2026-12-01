// 检索与图遍历（infra 层）
// 三路混合，用 RRF 融合（architecture.md §7）
//   ① FTS5 BM25（中文走单字切分，见 lib/fts.mjs）
//   ② 向量余弦（demo 用确定性哈希嵌入，接口与真实 embedding 一致）
//   ③ 图距离（ego 内一跳加权）
// 不做分数归一化：三层分数量纲不可比，归一化是伪科学。

import { buildMatchExpr, segmentForIndex } from "./lib/fts.mjs";

const RRF_K = 60;

/** 整理检索摘要高亮片段：转义裸尖括号、保留 <em> 标记并压缩空白，向量命中无 FTS 片段时提取正文摘要 */
export function formatSearchSnippet(rawSnippet, fallbackText = "", maxChars = 110) {
  if (rawSnippet && String(rawSnippet).trim()) {
    const placeholders = [];
    const safe = String(rawSnippet)
      .replace(/<\/?em>/g, tag => {
        placeholders.push(tag);
        return `\u0000${placeholders.length - 1}\u0000`;
      })
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\s+/g, " ")
      .trim();
    return safe.replace(/\u0000(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)]);
  }
  const plain = String(fallbackText || "").replace(/\s+/g, " ").trim();
  if (!plain) return null;
  const clipped = plain.length > maxChars ? plain.slice(0, maxChars).trimEnd() + "…" : plain;
  return clipped.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}


/** ① 全文检索 */
export function searchText(db, query, { limit = 30 } = {}) {
  const expr = buildMatchExpr(query);
  if (!expr) return [];
  try {
    return db
      .prepare(
        `SELECT node_id AS id,
                bm25(node_fts, 6.0, 1.0, 2.0) AS score,
                snippet(node_fts, 2, '<em>', '</em>', '…', 18) AS snip
           FROM node_fts JOIN nodes n ON n.id = node_fts.node_id
          WHERE node_fts MATCH ? AND n.deleted_at IS NULL AND n.status <> 'archived'
          ORDER BY score
          LIMIT ?`
      )
      .all(expr, limit);
  } catch {
    return [];
  }
}

/**
 * ② 向量检索。demo 不联网、不下载模型，用一种确定性"字符 n-gram 哈希 + 分桶"
 * 的伪嵌入占位；接口 signature 与真实 embedding 完全一致，替换只动 embedText()。
 * 这不是语义检索的替代品，只是让 RRF 三路通道都真实跑通、可被评测。
 */
const VEC_DIM = 256;

export function embedText(text) {
  const v = new Float32Array(VEC_DIM);
  const s = String(text || "").toLowerCase();
  if (!s) return v;
  // 单字 + 双字 gram，CJK 与英文都覆盖
  const grams = [];
  const chars = [...s.replace(/\s+/g, "")];
  for (let i = 0; i < chars.length; i++) {
    grams.push(chars[i]);
    if (i + 1 < chars.length) grams.push(chars[i] + chars[i + 1]);
  }
  for (const g of grams) {
    let h = 2166136261;
    for (let i = 0; i < g.length; i++) {
      h ^= g.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % VEC_DIM;
    v[idx] += 1;
  }
  let norm = 0;
  for (let i = 0; i < VEC_DIM; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < VEC_DIM; i++) v[i] /= norm;
  return v;
}

function gramsOf(text) {
  const s = String(text || "").toLowerCase().replace(/\s+/g, "");
  const out = [];
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    out.push(chars[i]);
    if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
  }
  return out;
}

/**
 * 查询覆盖率：查询里的 n-gram 有多少在文档中出现过。
 * 这是给"伪嵌入"这个占位实现加的护栏 —— 纯点积在哈希碰撞下会把全库都算命中，
 * 换成真 embedding 后这一层可以去掉（语义相似不等于字面重合）。
 */
function coverage(queryGrams, docGrams) {
  if (!queryGrams.length) return 0;
  const set = new Set(docGrams);
  let hit = 0;
  for (const g of queryGrams) if (set.has(g)) hit++;
  return hit / queryGrams.length;
}

export function searchVector(db, query, { limit = 30, exclude = [] } = {}) {
  const q = embedText(query);
  const qg = gramsOf(query);
  const rows = db
    .prepare(`SELECT id, title, body_md, asset_captions FROM nodes WHERE deleted_at IS NULL AND status <> 'archived'`)
    .all();
  const bad = new Set(exclude);
  const scored = [];
  for (const r of rows) {
    if (bad.has(r.id)) continue;
    const text = `${r.title} ${r.title} ${r.body_md} ${r.asset_captions}`;
    const v = embedText(text);
    let dot = 0;
    for (let i = 0; i < VEC_DIM; i++) dot += q[i] * v[i];
    const cov = coverage(qg, gramsOf(text));
    if (cov < 0.2) continue; // 一层护栏：字面上完全不沾边的不进候选
    scored.push({ id: r.id, score: dot * (0.5 + 0.5 * cov) });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  const cut = Math.max(0.05, top * 0.6);
  return scored.filter((s) => s.score >= cut).slice(0, limit);
}

/** ③ 图距离：从已完成检索的种子节点向外扩散 1 跳 */
export function searchGraph(db, seedIds, { limit = 30 } = {}) {
  if (!seedIds.length) return [];
  const marks = seedIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT e.dst_id AS id, MAX(e.weight) AS score
         FROM edges e JOIN nodes n ON n.id = e.dst_id
        WHERE n.deleted_at IS NULL AND n.status <> 'archived'
          AND e.deleted_at IS NULL AND e.status = 'active' AND e.src_id IN (${marks})
        GROUP BY e.dst_id
        UNION
       SELECT e.src_id AS id, MAX(e.weight) AS score
         FROM edges e JOIN nodes n ON n.id = e.src_id
        WHERE n.deleted_at IS NULL AND n.status <> 'archived'
          AND e.deleted_at IS NULL AND e.status = 'active' AND e.dst_id IN (${marks})
        GROUP BY e.src_id`
    )
    .all(...seedIds, ...seedIds);
  const seed = new Set(seedIds);
  return rows
    .filter((r) => !seed.has(r.id))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => ({ id: r.id, score: r.score }));
}

/** RRF 融合三路排名 */
export function rrf(lists) {
  const agg = new Map();
  lists.forEach((list, li) => {
    list.forEach((hit, rank) => {
      const cur = agg.get(hit.id) || { id: hit.id, score: 0, from: [], best: null };
      const contrib = 1 / (RRF_K + rank + 1);
      cur.score += contrib;
      cur.from.push(li);
      if (hit.snip) cur.snip = hit.snip;
      agg.set(hit.id, cur);
    });
  });
  return [...agg.values()].sort((a, b) => b.score - a.score);
}

export function search(db, query, { limit = 20, exclude = [] } = {}) {
  const text = searchText(db, query, { limit: limit * 2 });
  const vec = searchVector(db, query, { limit: limit * 2, exclude });
  const graph = searchGraph(db, text.slice(0, 3).map((h) => h.id), { limit });
  const fused = rrf([text, vec, graph]).slice(0, limit);

  const detail = db.prepare(
    `SELECT n.*, (SELECT COUNT(*) FROM edges e WHERE e.deleted_at IS NULL AND e.status='active' AND (e.src_id = n.id OR e.dst_id = n.id)) AS degree
       FROM nodes n WHERE n.id = ? AND n.deleted_at IS NULL AND n.status <> 'archived'`
  );
  return fused
    .map((h) => {
      const n = detail.get(h.id);
      if (!n) return null;
      return {
        node: shapeNode(n, db),
        score: Number(h.score.toFixed(5)),
        from: h.from,
        snippet: formatSearchSnippet(h.snip, n.body_md || n.raw_text),
      };
    })
    .filter(Boolean);
}

export function shapeNode(n, db) {
  if (!n) return null;
  return {
    id: n.id,
    kind: n.kind,
    isFolder: !!(n.is_folder || n.level === 2 || n.child_count > 0 || (db && db.prepare("SELECT 1 FROM edges WHERE dst_id = ? AND rel = 'part_of' AND status = 'active' AND deleted_at IS NULL LIMIT 1").get(n.id))),
    hasContent: !!(n.body_md?.trim() || n.raw_text?.trim() || (db && db.prepare("SELECT 1 FROM node_assets WHERE node_id = ? AND deleted_at IS NULL LIMIT 1").get(n.id))),
    level: n.level,
    title: n.title,
    body_md: n.body_md,
    // 原文单独给出去：详情页要把它折叠在"原始数据"里，而树里只展示 body_md
    raw_text: n.raw_text || "",
    has_raw: !!(n.raw_text && n.raw_text.trim()),
    // 有 summary_at 才说明 body_md 是总结；否则它只是原文
    summarized: !!n.summary_at,
    summary_at: n.summary_at ?? null,
    // 树的标记色（受控调色板键，null = 没上色）。深层节点由前端继承父色。
    color: n.color || null,
    starred: !!n.starred_at,
    starred_at: n.starred_at ?? null,
    status: n.status,
    origin: n.origin,
    confidence: n.confidence,
    created_at: n.created_at,
    updated_at: n.updated_at,
    degree: n.degree ?? 0,
    asset_captions: n.asset_captions || "",
  };
}

/**
 * ego network：从 seed 出发的 depth 跳子图。
 * 用递归 CTE，带 path 做环检测（只有 depth 上限没有环检测，三角形结构上会指数爆炸）。
 * 注意：SQLite 的递归 CTE 里 NOT LIKE 环检测在稠密图上很贵（beads#775 报告过 500 节点 120s），
 * 所以这里 depth 硬顶 3，超过就换应用层 BFS（见 neighborhoodBfs）。
 */
export function neighborhoodCte(db, seedId, { depth = 2, includeCandidates = false } = {}) {
  const d = Math.max(0, Math.min(3, Number(depth) || 2));
  const rows = db
    .prepare(
      `WITH RECURSIVE walk(id, depth) AS (
         SELECT ?, 0
         UNION
         SELECT CASE WHEN e.src_id = w.id THEN e.dst_id ELSE e.src_id END, w.depth + 1
           FROM edges e JOIN walk w ON (e.src_id = w.id OR e.dst_id = w.id)
          WHERE w.depth < ?
            AND e.deleted_at IS NULL
            AND (e.status = 'active' OR ? = 1)
       )
       SELECT id, MIN(depth) AS depth FROM walk GROUP BY id`
    )
    .all(seedId, d, includeCandidates ? 1 : 0);
  return rows;
}

/** 应用层 BFS：depth 大时用它，避免递归 CTE 的路径检测开销 */
export function neighborhoodBfs(db, seedId, { depth = 2, includeCandidates = false, maxNodes = 2000 } = {}) {
  const seen = new Map([[seedId, 0]]);
  let frontier = [seedId];
  const stmt = db.prepare(
    `SELECT DISTINCT CASE WHEN src_id = ? THEN dst_id ELSE src_id END AS id
       FROM edges
      WHERE (src_id = ? OR dst_id = ?) AND deleted_at IS NULL AND (status = 'active' OR ? = 1)`
  );
  for (let d = 1; d <= depth; d++) {
    const next = [];
    for (const id of frontier) {
      for (const r of stmt.all(id, id, id, includeCandidates ? 1 : 0)) {
        if (!seen.has(r.id)) {
          seen.set(r.id, d);
          next.push(r.id);
        }
        if (seen.size >= maxNodes) break;
      }
      if (seen.size >= maxNodes) break;
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return [...seen.entries()].map(([id, depth]) => ({ id, depth }));
}

/** 取子图（节点 + 边），供渲染与导出共用 */
export function subgraph(db, seedIds, { depth = 2, includeCandidates = false, maxNodes = 2000 } = {}) {
  const depthMap = new Map();
  for (const seed of seedIds) {
    const found = neighborhoodBfs(db, seed, { depth, includeCandidates, maxNodes });
    for (const { id, depth: d } of found) {
      const cur = depthMap.get(id);
      if (cur === undefined || d < cur) depthMap.set(id, d);
    }
  }
  const ids = [...depthMap.keys()].slice(0, maxNodes);
  if (!ids.length) return { nodes: [], edges: [], depths: {} };
  const marks = ids.map(() => "?").join(",");
  const nodes = db
    .prepare(
      `SELECT n.*, (SELECT COUNT(*) FROM edges e WHERE e.deleted_at IS NULL AND e.status='active' AND (e.src_id=n.id OR e.dst_id=n.id)) AS degree
         FROM nodes n WHERE n.id IN (${marks}) AND n.deleted_at IS NULL`
    )
    .all(...ids);
  const edges = db
    .prepare(
      `SELECT e.* FROM edges e
        WHERE e.src_id IN (${marks}) AND e.dst_id IN (${marks})
          AND e.deleted_at IS NULL AND (e.status='active' OR ? = 1)`
    )
    .all(...ids, ...ids, includeCandidates ? 1 : 0);
  const depths = {};
  for (const [id, d] of depthMap) depths[id] = d;
  return {
    nodes: nodes.map((n) => ({ ...shapeNode(n, db), depth: depths[n.id] ?? 0 })),
    edges: edges.map(shapeEdge),
    depths,
  };
}

export function shapeEdge(e) {
  return {
    id: e.id,
    source: e.src_id,
    target: e.dst_id,
    rel: e.rel,
    directed: !!e.directed,
    weight: e.weight,
    status: e.status,
    origin: e.origin,
    confidence: e.confidence,
    created_at: e.created_at,
  };
}

/** 全图（节点数受控），供主视图 */
export function fullGraph(db, { limit = 2000, includeCandidates = false } = {}) {
  const nodes = db
    .prepare(
      `SELECT n.*, (SELECT COUNT(*) FROM edges e WHERE e.deleted_at IS NULL AND e.status='active' AND (e.src_id=n.id OR e.dst_id=n.id)) AS degree
         FROM nodes n
        WHERE n.deleted_at IS NULL AND n.status <> 'archived'
        ORDER BY n.updated_at DESC LIMIT ?`
    )
    .all(limit);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = db
    .prepare(
      `SELECT * FROM edges WHERE deleted_at IS NULL AND (status='active' OR ? = 1)
        ORDER BY created_at DESC LIMIT ?`
    )
    .all(includeCandidates ? 1 : 0, limit * 4)
    .filter((e) => ids.has(e.src_id) && ids.has(e.dst_id));
  return {
    nodes: nodes.map((n) => ({ ...shapeNode(n, db), depth: 0 })),
    edges: edges.map(shapeEdge),
  };
}

export { segmentForIndex };
