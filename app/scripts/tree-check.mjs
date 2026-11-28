// 树操作验收：拖拽挂载、环检测、摘出成树、未归类、replay。
// 用法：node scripts/tree-check.mjs
const BASE = process.env.BASE || "http://127.0.0.1:5177";

const get = (p) => fetch(BASE + p).then(async (r) => {
  const t = await r.text();
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
});
const post = (p, body) => fetch(BASE + p, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body ?? {}),
}).then(async (r) => {
  const t = await r.text();
  return { ok: r.ok, status: r.status, body: t ? JSON.parse(t) : null };
});

let fail = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "  ok  " : "  FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!cond) fail++;
};

const findInTree = async (rootId, title) => {
  const v = await get(`/api/trees/${rootId}`);
  return v.nodes.find((n) => n.title === title) || null;
};
const sizes = async () => {
  const t = await get("/api/trees");
  return Object.fromEntries(t.trees.map((x) => [x.title, x.size]));
};

const main = async () => {
  const trees = await get("/api/trees");
  console.log(`树: ${trees.trees.map((t) => `${t.title}(${t.size})`).join(" · ")}  未归类=${trees.looseTotal}`);

  const agent = trees.trees.find((t) => t.title === "Agent 工程");
  const writing = trees.trees.find((t) => t.title === "写作与表达");
  const pkm = trees.trees.find((t) => t.title === "个人知识管理");
  check("四棵树都在", !!agent && !!writing && !!pkm);

  // 0. 先把上一轮测试挪走的节点放回原处
  const stray = await findInTree(writing.id, "混合检索优于单路");
  if (stray) {
    const rag = await findInTree(agent.id, "RAG 与检索");
    const r = await post(`/api/nodes/${stray.id}/move`, { parentId: rag.id });
    check("混合检索优于单路 移回 RAG 与检索", r.ok, JSON.stringify(r.body));
  }

  const before = await sizes();
  console.log("  移动前:", JSON.stringify(before));

  // 1. 把 Agent 树里的一个叶子挂到「写作与表达」的某个主题下
  const lang = await findInTree(writing.id, "语言");
  const chunk = await findInTree(agent.id, "chunk 大小决定召回质量");
  check("找到 chunk 节点", !!chunk);
  const r1 = await post(`/api/nodes/${chunk.id}/move`, { parentId: lang.id });
  check("chunk -> 语言（跨树挂载）", r1.ok && r1.body.events.length > 0, JSON.stringify(r1.body));
  let after = await sizes();
  check("源树变小、目标树变大",
    after["Agent 工程"] === before["Agent 工程"] - 1 && after["写作与表达"] === before["写作与表达"] + 1,
    JSON.stringify(after));

  const anc = await get(`/api/nodes/${chunk.id}/ancestors`);
  check("祖先链正确", anc.ancestors.map((a) => a.title).join(" > ") === "语言 > 写作与表达",
    anc.ancestors.map((a) => a.title).join(" > "));

  // 2. 环检测：把「写作与表达」挂到它自己的孙子下面
  const r2 = await post(`/api/nodes/${writing.id}/move`, { parentId: chunk.id });
  check("环检测拦截", !r2.ok && r2.body?.error?.code === "would_cycle",
    `${r2.status} ${r2.body?.error?.code} ${r2.body?.error?.message}`);

  // 3. 挂到自己下面
  const r3 = await post(`/api/nodes/${lang.id}/move`, { parentId: lang.id });
  check("挂到自己被拒", !r3.ok, r3.body?.error?.code);

  // 4. 摘出来单独成树
  const r4 = await post(`/api/nodes/${lang.id}/move`, { parentId: null });
  check("摘下成为新树", r4.ok && r4.body.events.includes("edge.deleted"), JSON.stringify(r4.body));
  const t5 = await get("/api/trees");
  const langAsTree = t5.trees.find((t) => t.title === "语言");
  check("「语言」出现在树列表里", !!langAsTree, `size=${langAsTree?.size}`);
  check("chunk 跟着走了", (await findInTree(langAsTree.id, "chunk 大小决定召回质量")) !== null ||
    (await findInTree(langAsTree.id, "chunk 大小决定召回质量")) !== null);

  // 5. 挂回原处（复用被软删的 part_of 边，不能撞 UNIQUE）
  const r6 = await post(`/api/nodes/${lang.id}/move`, { parentId: writing.id });
  check("挂回写作与表达（软删边复用）", r6.ok, JSON.stringify(r6.body));
  const r7 = await post(`/api/nodes/${chunk.id}/move`, { parentId: (await findInTree(agent.id, "RAG 与检索")).id });
  check("chunk 移回 RAG 与检索", r7.ok);

  // 6. 未归类
  const t6 = await get("/api/trees");
  console.log("  最终:", t6.trees.map((t) => `${t.title}(${t.size})`).join(" · "), "未归类=" + t6.looseTotal);
  check("没有节点凭空消失", t6.looseTotal === trees.looseTotal,
    `${trees.looseTotal} -> ${t6.looseTotal}`);

  // 7. 事件重放一致性（注意这个端点直接返回 {ok,diffs,events}，不是包在 replay 里）
  const h = await get("/api/events/health");
  check("事件重放一致", h.ok === true, JSON.stringify(h.diffs || []).slice(0, 200));

  console.log(fail === 0 ? "\n全部通过" : `\n${fail} 项失败`);
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error("tree-check 失败:", e.message);
  process.exit(1);
});
