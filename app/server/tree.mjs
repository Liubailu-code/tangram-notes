// 树视图（infra 层）
//
// 产品语义：用户不再关心"图的关系类型"，只关心"这条知识挂在哪棵树的哪个位置"。
// 因此树结构只由一种边决定：part_of（src 属于 dst，即 src 是子、dst 是父），
// 且必须是 active —— 候选边不参与建树，AI 永远无法凭提议改变你的知识结构。
//
// 一个节点最多有一个 active 的 part_of 父边（多父会变成 DAG，用户要的是树）。
// 这是不变量，由 node.move 命令维护，读取侧做防御性去重。

import { shapeNode } from "./search.mjs";

const PART_OF = "part_of";
const MAX_TREE_NODES = 5000;

/**
 * 列出所有「领域树」的根，以及没有归类的散点。
 * 根 = 没有 active part_of 父边、且至少有一个孩子的节点。
 * 散点 = 既没有父也没有孩子 —— 独立成树没有意义，单独归到「未归类」。
 */
export function listTrees(db) {
  const rows = db
    .prepare(
      `SELECT n.*,
              (SELECT COUNT(*) FROM edges e JOIN nodes child ON child.id = e.src_id
                 WHERE e.rel = ? AND e.dst_id = n.id AND e.deleted_at IS NULL AND e.status = 'active'
                   AND child.deleted_at IS NULL AND child.status <> 'archived') AS children,
              (SELECT COUNT(*) FROM edges e
                 WHERE e.rel = ? AND e.src_id = n.id AND e.deleted_at IS NULL AND e.status = 'active') AS parents
         FROM nodes n
        WHERE n.deleted_at IS NULL AND n.status <> 'archived'`
    )
    .all(PART_OF, PART_OF);

  const trees = [];
  const loose = [];
  for (const r of rows) {
    if (r.parents > 0) continue; // 不是根
    const item = {
      id: r.id,
      title: r.title,
      kind: r.kind,
      isFolder: true,
      hasContent: shapeNode(r, db).hasContent,
      level: r.level,
      color: r.color || null,
      childCount: r.children,
      updated_at: r.updated_at,
    };
    if (r.is_folder || r.children > 0 || (r.level === 2 && r.status === "active")) trees.push(item);
    else loose.push(item);
  }
  trees.sort((a, b) => b.childCount - a.childCount || b.updated_at - a.updated_at);
  loose.sort((a, b) => b.updated_at - a.updated_at);

  // 每棵树的规模（含孙节点），侧栏显示"这棵树有多大"比"几个孩子"更有信息量
  for (const t of trees) t.size = countDescendants(db, t.id);

  return { trees, loose, total: trees.length, looseTotal: loose.length };
}

/** 子树规模：沿 part_of 向下，用 visited 防环。 */
export function countDescendants(db, rootId) {
  const seen = new Set([rootId]);
  let frontier = [rootId];
  const stmt = db.prepare(
    `SELECT e.src_id FROM edges e JOIN nodes child ON child.id = e.src_id
      WHERE e.rel = ? AND e.dst_id = ? AND e.deleted_at IS NULL AND e.status = 'active'
        AND child.deleted_at IS NULL AND child.status <> 'archived'`
  );
  while (frontier.length) {
    const next = [];
    for (const id of frontier) {
      for (const r of stmt.all(PART_OF, id)) {
        if (seen.has(r.src_id)) continue;
        seen.add(r.src_id);
        next.push(r.src_id);
      }
      if (seen.size > MAX_TREE_NODES) return seen.size;
    }
    frontier = next;
  }
  return seen.size;
}

/**
 * 展开一棵树。返回扁平数组，每个节点带 parentId 与 depth，
 * 前端据此渲染缩进树 —— 扁平数组比嵌套对象好做增量更新和拖拽。
 */
export function treeOf(db, rootId, { maxNodes = MAX_TREE_NODES } = {}) {
  const root = db.prepare(`SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL AND status <> 'archived'`).get(rootId);
  if (!root) return { root: null, nodes: [], truncated: false };

  const rows = db
    .prepare(
      `SELECT n.*, (SELECT COUNT(*) FROM edges e JOIN nodes child ON child.id = e.src_id
                      WHERE e.rel = ? AND e.dst_id = n.id AND e.deleted_at IS NULL AND e.status = 'active'
                        AND child.deleted_at IS NULL AND child.status <> 'archived') AS child_count
         FROM nodes n WHERE n.deleted_at IS NULL AND n.status <> 'archived'`
    )
    .all(PART_OF);
  const byId = new Map(rows.map((r) => [r.id, r]));

  // 一次取出全部 active part_of 边，在内存里建邻接表（SQL 逐层查会更慢且需要 N 次往返）
  const childEdges = db
    .prepare(
      `SELECT src_id, dst_id FROM edges
        WHERE rel = ? AND deleted_at IS NULL AND status = 'active'
        ORDER BY created_at`
    )
    .all(PART_OF);

  const children = new Map();
  for (const e of childEdges) {
    if (!children.has(e.dst_id)) children.set(e.dst_id, []);
    children.get(e.dst_id).push(e.src_id);
  }

  const out = [];
  const seen = new Set();
  const walk = (id, parentId, depth) => {
    if (seen.has(id) || out.length >= maxNodes) return;
    seen.add(id);
    const n = byId.get(id);
    if (!n) return;
    out.push({
      ...shapeNode(n, db),
      parentId,
      depth,
      childCount: n.child_count || 0,
    });
    for (const kid of children.get(id) || []) walk(kid, id, depth + 1);
  };
  walk(rootId, null, 0);

  return { root: shapeNode(root, db), nodes: out, truncated: out.length >= maxNodes };
}

/**
 * 节点的祖先链（用于面包屑、以及拖拽时的环检测提示）。
 * 返回从最近父节点到根的顺序。
 */
export function ancestorsOf(db, nodeId, { limit = 64 } = {}) {
  const stmt = db.prepare(
    `SELECT dst_id FROM edges
      WHERE rel = ? AND src_id = ? AND deleted_at IS NULL AND status = 'active'
      ORDER BY created_at DESC LIMIT 1`
  );
  const out = [];
  const seen = new Set([nodeId]);
  let cur = stmt.get(PART_OF, nodeId);
  let guard = 0;
  while (cur && guard++ < limit) {
    if (seen.has(cur.dst_id)) break;
    seen.add(cur.dst_id);
    const n = db.prepare(`SELECT id, title, level FROM nodes WHERE id = ? AND deleted_at IS NULL`).get(cur.dst_id);
    if (!n) break;
    out.push(n);
    cur = stmt.get(PART_OF, n.id);
  }
  return out;
}

/** 把一组节点按 parentId 组装成嵌套树（前端也可以自己组装，这里给 CLI/导出用）。 */
export function nest(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, { ...n, children: [] }]));
  const roots = [];
  for (const n of byId.values()) {
    if (n.parentId && byId.has(n.parentId)) byId.get(n.parentId).children.push(n);
    else roots.push(n);
  }
  return roots;
}

/**
 * 收藏夹森林。
 *
 * 与知识树的设计差异（见 ADR-0011）：
 *   - 这里用 `collections.parent_id` 自引用，而不是 part_of 边。
 *     收藏夹不是知识，不需要多归属/跨设备合并那一套；一张小表就够。
 *   - 内置的「收藏」夹（is_default=1）内容直接读 `nodes.starred_at`，
 *     不写 `collection_items`。这样"取消星标"和"从收藏夹移除"永远是同一个状态。
 *
 * 返回扁平数组（带 depth + parentId），前端缩进渲染。
 */
export function listCollections(db) {
  const rows = db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM collections k
                     WHERE k.parent_id = c.id AND k.deleted_at IS NULL) AS childCount,
              (SELECT COUNT(*) FROM collection_items ci JOIN nodes n ON n.id = ci.node_id
                 WHERE ci.collection_id = c.id AND ci.deleted_at IS NULL
                   AND n.deleted_at IS NULL AND n.status <> 'archived') AS ownItems
         FROM collections c WHERE c.deleted_at IS NULL`
    )
    .all();

  // 内置收藏夹的"条目数"来自星标，不是 collection_items
  const starredCount = db
    .prepare(`SELECT COUNT(*) c FROM nodes WHERE starred_at IS NOT NULL AND deleted_at IS NULL AND status <> 'archived'`)
    .get().c;

  const kids = new Map();
  for (const r of rows) {
    const p = r.parent_id || null;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(r);
  }

  const out = [];
  const walk = (parentId, depth) => {
    for (const r of (kids.get(parentId) || []).sort((a, b) => (a.created_at - b.created_at) || a.title.localeCompare(b.title))) {
      out.push({
        id: r.id,
        parentId: r.parent_id || null,
        title: r.title,
        isDefault: !!r.is_default,
        depth,
        childCount: r.childCount,
        itemCount: r.is_default ? starredCount : r.ownItems,
        createdAt: r.created_at,
      });
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return { collections: out, starredCount };
}

/** 某个收藏夹里的笔记。内置收藏夹读星标，其余读 collection_items。 */
export function collectionNodes(db, id, { limit = 200 } = {}) {
  const col = db.prepare(`SELECT * FROM collections WHERE id = ? AND deleted_at IS NULL`).get(id);
  if (!col) return { collection: null, items: [] };
  const base = col.is_default
    ? db
        .prepare(
          `SELECT * FROM nodes WHERE starred_at IS NOT NULL AND deleted_at IS NULL AND status <> 'archived'
            ORDER BY starred_at DESC LIMIT ?`
        )
        .all(limit)
    : db
        .prepare(
          `SELECT n.* FROM nodes n JOIN collection_items ci ON ci.node_id = n.id
            WHERE ci.collection_id = ? AND ci.deleted_at IS NULL AND n.deleted_at IS NULL AND n.status <> 'archived'
            ORDER BY ci.created_at DESC LIMIT ?`
        )
        .all(id, limit);
  return {
    collection: { id: col.id, title: col.title, isDefault: !!col.is_default, parentId: col.parent_id || null },
    items: base.map((n) => shapeNode(n, db)),
  };
}

/** 一条笔记被放进了哪些收藏夹（详情页显示"已在 2 个夹子里"）。 */
export function collectionsOfNode(db, nodeId) {
  return db
    .prepare(
      `SELECT c.id, c.title FROM collection_items ci
         JOIN collections c ON c.id = ci.collection_id
        WHERE ci.node_id = ? AND ci.deleted_at IS NULL AND c.deleted_at IS NULL
        ORDER BY c.title`
    )
    .all(nodeId);
}

/**
 * 完整路径（根 → 该节点），用于面包屑与"建议归入：A / B / C"。
 * ancestorsOf 是"从近到远"，这里是反过来的展示顺序。
 */
export function pathOf(db, nodeId, { limit = 64 } = {}) {
  const self = db.prepare(`SELECT id, title, level, color FROM nodes WHERE id = ? AND deleted_at IS NULL`).get(nodeId);
  if (!self) return [];
  return [...ancestorsOf(db, nodeId, { limit }).reverse(), self];
}

/** 收藏区：按收藏时间倒序。收藏是用户亲手点的，不设上限（侧栏自己折叠）。 */
export function starredNodes(db, { limit = 50 } = {}) {
  return db
    .prepare(
      `SELECT * FROM nodes
        WHERE starred_at IS NOT NULL AND deleted_at IS NULL AND status <> 'archived'
        ORDER BY starred_at DESC LIMIT ?`
    )
    .all(limit)
    .map((n) => shapeNode(n, db));
}

/**
 * "未归类" = 既没有 active part_of 父边、也没有孩子的节点。
 * 这就是原来独立的「待确认」页要承载的东西 —— 现在直接长在侧栏上，
 * 所以每条要带：有没有图（缩略图）、是不是还在处理、agent 建议挂到哪。
 */
export function looseNodes(db, { limit = 200 } = {}) {
  const rows = db
    .prepare(
      `SELECT n.* FROM nodes n
        WHERE n.deleted_at IS NULL AND n.status <> 'archived'
          AND n.is_folder = 0
          AND NOT (n.level = 2 AND n.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.rel = ? AND e.src_id = n.id AND e.deleted_at IS NULL AND e.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.rel = ? AND e.dst_id = n.id AND e.deleted_at IS NULL AND e.status = 'active')
        ORDER BY n.created_at DESC LIMIT ?`
    )
    .all(PART_OF, PART_OF, limit);
  return rows.map((n) => shapeNode(n, db));
}

