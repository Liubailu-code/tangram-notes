// ExportPlan：章节子树 -> FilePlan[] 的纯函数（ADR-0007）
//
// 不碰文件系统：输入 (Subgraph, Options)，输出文件计划。写盘在 infra/export/writer。
// 这样"导出内容对不对"可以完全脱离磁盘测试，和 reduce/project 一个原则。

import { RELS } from "./lib/domain.mjs";

/**
 * @param {object} input
 *   root: node id（章节根）
 *   nodes: 全部可见节点（含 root 与其后代）
 *   edges: 子图内的边
 *   assets: Map<node_id, [{asset_id, role, ord, caption, filename, mime}]>
 *   tags:  Map<node_id, string[]>
 * @param {object} opts
 *   edgeStyle: 'wikilink' | 'relative'
 *   split: boolean
 *   includeAssets: boolean
 *   frontmatter: boolean
 *   folderName: string
 */
export function buildExportPlan(input, opts = {}) {
  const o = {
    edgeStyle: "relative",
    split: true,
    includeAssets: true,
    frontmatter: true,
    folderName: "export",
    ...opts,
  };
  const { root, nodes = [], edges = [], assets = new Map(), tags = new Map() } = input;

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const rootNode = byId.get(root);
  if (!rootNode) throw new Error(`导出根节点不存在：${root}`);

  // 1) 构建树：优先用 part_of 边确定父子关系，其次用 level 推断。
  //    关键：**不是所有拿到的节点都算子树成员** —— 只有能沿 part_of 链或 level 层级
  //    追溯到 root 的节点才属于这次导出。曾经把 subgraph 里的所有节点都挂在 root 下，
  //    导出结果混进了无关笔记（实测发现）。
  const children = new Map(); // parentId -> [node]
  const parentOf = new Map();
  const sorted = [...nodes].sort((a, b) => a.level - b.level || a.created_at - b.created_at);

  // 直接父：part_of 边（A part_of B 表示 A 属于 B）
  const partOfParent = new Map();
  for (const e of edges) {
    if (e.rel === "part_of" && byId.has(e.source) && byId.has(e.target)) {
      partOfParent.set(e.source, e.target);
    }
  }

  const reachable = new Set([root]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of sorted) {
      if (reachable.has(n.id)) continue;
      const p = partOfParent.get(n.id);
      if (p && reachable.has(p)) {
        reachable.add(n.id);
        parentOf.set(n.id, p);
        if (!children.has(p)) children.set(p, []);
        children.get(p).push(n);
        changed = true;
      }
    }
  }
  // 没有任何 part_of 可依的、但 level 更高的节点：按 level 归到 root（章节本身）
  for (const n of sorted) {
    if (reachable.has(n.id) || n.id === root) continue;
    if (n.level > rootNode.level) {
      reachable.add(n.id);
      parentOf.set(n.id, root);
      if (!children.has(root)) children.set(root, []);
      children.get(root).push(n);
    }
  }

  const exportNodes = nodes.filter((n) => reachable.has(n.id));
  const exportEdges = edges.filter(
    (e) => reachable.has(e.source) && reachable.has(e.target)
  );

  // 2) 每个节点一篇
  const files = [];
  const slugOf = (n) => slug(n.title) || n.id.slice(-8);
  const fileFor = new Map();
  const usedNames = new Set();
  const order = [];
  (function walk(id, depth) {
    const n = byId.get(id);
    if (!n) return;
    order.push({ node: n, depth });
    for (const c of (children.get(id) || [])) walk(c.id, depth + 1);
  })(root, 0);

  let seq = 0;
  for (const { node } of order) {
    let base = slugOf(node);
    if (node.id === root) base = "index";
    let name = base + ".md";
    let k = 2;
    while (usedNames.has(name)) name = `${base}-${k++}.md`;
    usedNames.add(name);
    fileFor.set(node.id, name);
    seq++;
  }

  for (const { node, depth } of order) {
    // 只渲染两端都在导出集内的边；跨出子树的边渲染为「外部引用」占位，
    // 而不是静默丢弃（用户会问"我明明连了另一章"）。
    const outEdges = exportEdges.filter(
      (e) => e.source === node.id || (!e.directed && e.target === node.id)
    );
    const external = edges.filter((e) => {
      if (!(e.source === node.id || (!e.directed && e.target === node.id))) return false;
      const otherId = e.source === node.id ? e.target : e.source;
      return !reachable.has(otherId);
    });
    const related = [
      ...outEdges.map((e) => {
        const otherId = e.source === node.id ? e.target : e.source;
        const other = byId.get(otherId);
        const meta = RELS[e.rel] || { zh: e.rel, directed: true };
        const arrow = e.directed ? (e.source === node.id ? "→" : "←") : "↔";
        const target = other ? linkFor(other, o.edgeStyle, fileFor.get(other.id)) : otherId;
        return `- **${e.rel}**（${meta.zh}）${arrow} ${target}`;
      }),
      ...external.map((e) => {
        const otherId = e.source === node.id ? e.target : e.source;
        const other = byId.get(otherId);
        const meta = RELS[e.rel] || { zh: e.rel, directed: true };
        const arrow = e.directed ? (e.source === node.id ? "→" : "←") : "↔";
        return `- **${e.rel}**（${meta.zh}）${arrow} 外部引用：${other ? other.title : otherId}`;
      }),
    ];

    const myAssets = assets.get(node.id) || [];
    const assetLines = myAssets
      .filter((a) => o.includeAssets)
      .sort((a, b) => a.ord - b.ord)
      .map((a) => {
        const cap = a.caption ? escapeMd(a.caption) : `${a.role === "primary" ? "原图" : "附图"} ${a.asset_id.slice(-8)}`;
        return `![${cap}](assets/${a.filename})`;
      });

    const fm = o.frontmatter
      ? [
          "---",
          `id: ${node.id}`,
          `title: ${yamlStr(node.title)}`,
          `kind: ${node.kind}`,
          `level: ${node.level}`,
          `status: ${node.status}`,
          `created: ${new Date(node.created_at).toISOString()}`,
          `updated: ${new Date(node.updated_at).toISOString()}`,
          `tags: [${(tags.get(node.id) || []).map((t) => yamlStr(t)).join(", ")}]`,
          "---",
          "",
        ].join("\n")
      : "";

    // split=true 时每个文件是独立文档，标题一律用 `#`（层级由目录表达）；
    // split=false 时才用 `##`/`###` 表达层级，否则整篇只有一个 `#` 会很怪。
    const heading = o.split
      ? "# " + node.title
      : "#".repeat(Math.min(6, 1 + depth)) + " " + node.title;
    const body = (node.body_md || "").trim();
    const parts = [fm + heading, ""];
    if (body) parts.push(body, "");
    if (assetLines.length) parts.push(...assetLines.flatMap((l) => [l, ""]));
    if (related.length) parts.push("## 相关", "", ...related, "");

    files.push({
      name: fileFor.get(node.id),
      role: node.id === root ? "index" : "node",
      nodeId: node.id,
      content: parts.join("\n").replace(/\n{3,}/g, "\n\n"),
    });
  }

  // 3) 资产清单：按内容哈希前 8 位命名，避免中文与重名。
  //    只收导出集内节点的资产 —— 否则导出目录里会混进无关图片。
  const assetFiles = [];
  if (o.includeAssets) {
    const seen = new Set();
    for (const n of exportNodes) {
      for (const a of assets.get(n.id) || []) {
        if (seen.has(a.filename)) continue;
        seen.add(a.filename);
        assetFiles.push({ name: `assets/${a.filename}`, assetId: a.asset_id });
      }
    }
  }

  // 4) 根节点附目录
  if (o.split && children.get(root)?.length) {
    const idx = files.find((f) => f.nodeId === root);
    const toc = order
      .filter((o2) => o2.node.id !== root)
      .map(({ node, depth: d }) => `${"  ".repeat(Math.max(0, d - 1))}- [${node.title}](${fileFor.get(node.id)})`);
    idx.content += "\n## 目录\n\n" + toc.join("\n") + "\n";
  }

  return { files, assets: assetFiles, root: { id: root, title: rootNode.title } };
}

function linkFor(node, style, filename) {
  if (style === "wikilink") return `[[${node.title}]]`;
  return `[${node.title}](${encodeURI(filename)})`;
}

function slug(title) {
  return String(title || "")
    .trim()
    .replace(/[\\/:*?"<>|#%&{}$!'@`+=~^\[\]]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

function yamlStr(s) {
  const str = String(s ?? "");
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(str) || str === "" || /^\s|\s$/.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function escapeMd(s) {
  return String(s).replace(/[\[\]]/g, "\\$&");
}

export { slug };
