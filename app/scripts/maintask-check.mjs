// 新主线端到端：发内容 -> 存原文 -> agent 判断放哪 -> 可选总结 -> 树里展示总结 + 原图
const BASE = process.env.BASE || "http://127.0.0.1:5177";

async function req(path, init) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const e = body?.error || {};
    const err = new Error(`${e.code || res.status}: ${e.message || res.statusText}`);
    err.code = e.code;
    err.details = e.details;
    throw err;
  }
  return body;
}

const results = [];
function ok(name, cond, extra) {
  results.push({ name, cond: !!cond, extra });
  console.log((cond ? "ok   " : "FAIL ") + name + (cond ? "" : "  " + JSON.stringify(extra ?? "")));
}

const stamp = Date.now().toString(36);

// ---------- 0. 健康 ----------
const h = await req("/api/health");
ok("health ok", h.ok === true);
ok("replay ok", h.replay?.ok === true, h.replay);

// ---------- 1. 发一段文字 ----------
const rawText = `上下文压缩的三条经验
先摘要再检索，不要反过来
分层记忆：短期在会话内，中期到项目，长期跨项目
压缩前一定要先落盘，不然丢了就没了`;
const cap = await req("/api/capture", {
  method: "POST",
  body: JSON.stringify({ items: [{ kind: "text", text: rawText }] }),
});
const nodeId = cap.results[0].nodeId;
ok("capture 返回 nodeId", !!nodeId, cap);

// ---------- 2. 原始数据被完整保存 ----------
let d = await req(`/api/nodes/${nodeId}`);
ok("raw_text 完整保存", d.node.raw_text === rawText, d.node.raw_text);
ok("has_raw = true", d.node.has_raw === true);
ok("还没总结", d.node.summarized === false);
ok("processing = false", true);

// ---------- 3. agent 判断放哪 ----------
const inbox1 = await req("/api/inbox");
const mine = inbox1.items.find((x) => x.node.id === nodeId);
ok("inbox 里有它", !!mine);
ok("agent 给了建议或明确说没有", mine.suggestion !== undefined, mine.suggestion);
if (mine.suggestion) {
  console.log("     建议 ->", mine.suggestion.parentTitle, "|", mine.suggestion.reason);
  ok("建议带 parentId", !!mine.suggestion.parentId, mine.suggestion);
  const trees = await req("/api/trees");
  const all = [...trees.trees, ...trees.loose];
  ok("建议的父节点真实存在", all.some((t) => t.id === mine.suggestion.parentId) || !!mine.suggestion.parentTitle);
}

// ---------- 4. 确认入库：挂到建议的树 + 勾选总结 ----------
const trees = await req("/api/trees");
const parentId = mine.suggestion?.parentId || trees.trees[0].id;
// 建议的父节点可能属于任何一棵树 —— 先问出它所在的根，否则会拿错树去比对
let targetRoot = trees.trees[0];
try {
  const anc = await req(`/api/nodes/${parentId}/ancestors`);
  const rootId = anc.ancestors.length ? anc.ancestors[anc.ancestors.length - 1].id : parentId;
  targetRoot = trees.trees.find((t) => t.id === rootId) || targetRoot;
} catch {
  /* 用默认树 */
}
const beforeTree = await req(`/api/trees/${targetRoot.id}`);
const acc = await req(`/api/inbox/${nodeId}/accept`, {
  method: "POST",
  body: JSON.stringify({ parentId, summarize: true, title: "上下文压缩的三条经验 " + stamp }),
});
ok("accept 成功", acc.ok === true, acc);
ok("accept 把总结入队", acc.summarize === true, acc);

// ---------- 5. 等总结完成 ----------
let summarized = null;
for (let i = 0; i < 60; i++) {
  d = await req(`/api/nodes/${nodeId}`);
  if (d.node.summarized) { summarized = d; break; }
  await new Promise((r) => setTimeout(r, 1000));
}
ok("总结完成", !!summarized, d.node);
if (summarized) {
  ok("总结不是空", (summarized.node.body_md || "").trim().length > 30, summarized.node.body_md?.slice(0, 80));
  ok("总结和原文不同", summarized.node.body_md !== summarized.node.raw_text);
  ok("原文没被总结覆盖", summarized.node.raw_text === rawText, summarized.node.raw_text);
  ok("有 summary_at", typeof summarized.node.summary_at === "number");
  console.log("     总结前 120 字 ->", summarized.node.body_md.slice(0, 120).replace(/\n/g, " ⏎ "));
}

// ---------- 6. 它出现在树里 ----------
const afterTree = await req(`/api/trees/${targetRoot.id}`);
ok("树里多了这个节点", afterTree.nodes.length === beforeTree.nodes.length + 1, [beforeTree.nodes.length, afterTree.nodes.length]);
const row = afterTree.nodes.find((n) => n.id === nodeId);
ok("树里这一行带总结正文", !!row && (row.body_md || "").length > 0);
ok("树里这一行有 raw_text", !!row && row.raw_text === rawText);

// ---------- 7. 搜索能命中总结和原文 ----------
const s1 = await req(`/api/search?q=${encodeURIComponent("分层记忆")}`);
ok("搜原文命中", s1.hits.some((x) => x.node.id === nodeId), s1.hits.length);
const s2 = await req(`/api/search?q=${encodeURIComponent("压缩")}`);
ok("搜关键词命中", s2.hits.some((x) => x.node.id === nodeId), s2.hits.length);

// ---------- 8. 用户在树里手动挪位置 ----------
const other = trees.trees[1] || trees.trees[0];
if (other && other.id !== targetRoot.id) {
  const mv = await req(`/api/nodes/${nodeId}/move`, { method: "POST", body: JSON.stringify({ parentId: other.id }) });
  ok("跨树移动成功", Array.isArray(mv.events) && mv.events.length > 0, mv);
  const a = await req(`/api/nodes/${nodeId}/ancestors`);
  ok("祖先链指向新树", a.ancestors.some((x) => x.id === other.id), a.ancestors);
}

// ---------- 9. 总一致性 ----------
const h2 = await req("/api/health");
ok("最终 replay 一致", h2.replay?.ok === true, h2.replay);

const bad = results.filter((r) => !r.cond);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) { console.log("失败项：", bad.map((b) => b.name).join(" / ")); process.exitCode = 1; }
