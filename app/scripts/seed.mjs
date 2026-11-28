// 演示数据种子：造 4 棵领域树 + 若干交叉引用 + 2 条待确认 Inbox。
// 幂等：重复跑不会重复建（同名节点会 duplicate_title，这里 catch 后用搜索找回 id）。
// 用法：node scripts/seed.mjs

const BASE = process.env.BASE || "http://127.0.0.1:5177";

const post = async (p, body) => {
  const r = await fetch(BASE + p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
};

/**
 * 一棵树用一个嵌套结构描述：
 *   { key, title, level, body, tags, children: [...] }
 * part_of 由 node.create 的 parentId 直接建立（不额外发边请求），
 * 这样"树"就是数据的原生结构，而不是事后拼出来的。
 */
const TREES = [
  {
    key: "agent",
    title: "Agent 工程",
    level: 2,
    body: "把 LLM 变成可靠系统的一整套工程实践。",
    tags: ["agent"],
    children: [
      {
        key: "prompt",
        title: "Prompt 工程",
        body: "如何让模型稳定地产出想要的结构与语气。",
        tags: ["prompt"],
        children: [
          { key: "role", title: "角色-任务-约束-示例", body: "prompt 的四段式。少样本示例通常比长篇指令更稳。", tags: ["prompt"] },
          { key: "schema", title: "结构化输出要显式约束", body: "用 JSON Schema + response_format，而不是在 prompt 里写「请输出 JSON」。", tags: ["prompt"] },
        ],
      },
      {
        key: "rag",
        title: "RAG 与检索",
        body: "让模型的回答有据可依，而不是靠记忆。",
        tags: ["rag"],
        children: [
          { key: "chunk", title: "chunk 大小决定召回质量", body: "切太碎丢语义，切太大稀释相关性。按语义边界切，不要按字数硬切。", tags: ["rag"] },
          { key: "rerank", title: "先召回再重排", body: "向量召回负责「不错过」，重排负责「排得准」。两阶段比单阶段强很多。", tags: ["rag"] },
          { key: "hybrid", title: "混合检索优于单路", body: "BM25 抓关键词，向量抓语义，用 RRF 融合，不需要归一化分数。", tags: ["rag"] },
        ],
      },
      {
        key: "ctx",
        title: "上下文管理",
        body: "上下文窗口不是记忆，需要主动组织。",
        tags: ["context"],
        children: [
          { key: "window", title: "上下文窗口不是记忆", body: "窗口是工作台，不是仓库。真正的记忆要靠外部存储 + 检索。", tags: ["context"] },
          { key: "compress", title: "上下文压缩的三种手段", body: "摘要、检索、分层记忆。代价与保真度各不相同。", tags: ["context"] },
        ],
      },
      {
        key: "eval",
        title: "评测与回归",
        body: "没有 golden set 的 prompt 迭代是在黑暗里改代码。",
        tags: ["eval"],
        children: [
          { key: "golden", title: "golden set 是迭代的地基", body: "30-50 条真实样本 + 期望输出，改一次 prompt 就跑一次。", tags: ["eval"] },
        ],
      },
    ],
  },
  {
    key: "product",
    title: "产品方法论",
    level: 2,
    body: "从需求到指标，把「做对的事」拆成可执行的动作。",
    tags: ["product"],
    children: [
      {
        key: "insight",
        title: "需求洞察",
        body: "用户说的需求往往不是真实需求，要看他实际在做什么。",
        tags: ["product"],
        children: [
          { key: "jtbd", title: "Jobs to be Done", body: "用户不是买产品，是雇它来完成一件事。描述任务，而不是描述功能。", tags: ["product"] },
          { key: "interview", title: "访谈问过去，不问未来", body: "「你上次遇到这个问题是什么时候」比「你希望有什么功能」有用得多。", tags: ["product"] },
        ],
      },
      {
        key: "metric",
        title: "指标体系",
        body: "一个产品最多一个北极星指标，其余都是分解。",
        tags: ["metric"],
        children: [
          { key: "northstar", title: "北极星指标的选择", body: "要同时满足：反映用户价值、能驱动团队、不被短期操作扭曲。", tags: ["metric"] },
          { key: "guardrail", title: "护栏指标", body: "主指标之外必须有反向指标，否则优化会走偏。", tags: ["metric"] },
        ],
      },
      {
        key: "growth",
        title: "增长与留存",
        body: "留存是增长的前置条件，不是结果。",
        tags: ["growth"],
        children: [
          { key: "aha", title: "Aha moment 要具体到行为", body: "「7 天内创建 3 个文档」比「用户感受到价值」可测量得多。", tags: ["growth"] },
          { key: "churn", title: "流失要分阶段归因", body: "首日流失、激活失败、使用衰减是三种完全不同的问题。", tags: ["growth"] },
        ],
      },
    ],
  },
  {
    key: "writing",
    title: "写作与表达",
    level: 2,
    body: "把想法变成别人愿意读完的文字。",
    tags: ["writing"],
    children: [
      {
        key: "structure",
        title: "结构",
        body: "先搭骨架再填肉，读者才有路可走。",
        tags: ["writing"],
        children: [
          { key: "pyramid", title: "金字塔原理", body: "结论先行，论据分层。每一层都必须回答上一层的问题。", tags: ["writing"] },
          { key: "oneidea", title: "一段一个意思", body: "段落是逻辑单位不是排版单位。观点换了就换段。", tags: ["writing"] },
        ],
      },
      {
        key: "language",
        title: "语言",
        body: "删掉形容词，留下的动词会自己说话。",
        tags: ["writing"],
        children: [
          { key: "concrete", title: "具体名词胜过抽象名词", body: "「一只灰色的猫」比「一种动物」更容易被记住。", tags: ["writing"] },
          { key: "rhythm", title: "句长要有节奏", body: "长句铺陈，短句收束。连续三个长句会让人喘不过气。", tags: ["writing"] },
        ],
      },
      {
        key: "revise",
        title: "修改",
        body: "初稿是给自己看的，修改才是给别人看的。",
        tags: ["writing"],
        children: [
          { key: "coldread", title: "隔一天再读", body: "刚写完时读的是你脑子里的版本，不是纸上的版本。", tags: ["writing"] },
          { key: "cut", title: "先砍 20%", body: "任何初稿都能无损删掉五分之一，这部分通常是铺垫和重复。", tags: ["writing"] },
        ],
      },
    ],
  },
  {
    key: "pkm",
    title: "个人知识管理",
    level: 2,
    body: "让知识能被再次找到、并且真的用上。",
    tags: ["pkm"],
    children: [
      {
        key: "notation",
        title: "笔记法",
        body: "记录是为了将来能用，不是为了当下安心。",
        tags: ["pkm"],
        children: [
          { key: "atomic", title: "一卡一事", body: "一张卡只写一个想法，才能被复用到不同上下文里。", tags: ["pkm"] },
          { key: "ownwords", title: "用自己的话重写", body: "抄下来的是作者的，重写过的才是你的。", tags: ["pkm"] },
        ],
      },
      {
        key: "review",
        title: "复习",
        body: "没有复习机制的知识库只是一个更精致的垃圾桶。",
        tags: ["pkm"],
        children: [
          { key: "spaced", title: "间隔重复", body: "遗忘曲线决定复习时机，而不是靠「想起来就看一眼」。", tags: ["pkm"] },
          { key: "resurface", title: "让旧笔记重新出现", body: "随机漫游比分类浏览更容易触发联想。", tags: ["pkm"] },
        ],
      },
      {
        key: "tool",
        title: "工具",
        body: "工具决定下限，方法决定上限。",
        tags: ["pkm"],
        children: [
          { key: "local", title: "本地优先的三个承诺", body: "断网可用、数据在用户机器上、可完整导出。", tags: ["product"] },
          { key: "eventlog", title: "事件日志是唯一真相源", body: "先写事件再投影成表。审计、撤销、同步全部免费获得。", tags: ["arch"] },
        ],
      },
    ],
  },
];

/** 跨树的语义关系（不是树结构，只用于详情页的"相关"）。树视图不渲染它们。 */
const LINKS = [
  ["role", "schema", "prerequisite_of"],
  ["chunk", "rerank", "prerequisite_of"],
  ["rerank", "hybrid", "derived_from"],
  ["window", "compress", "prerequisite_of"],
  ["compress", "window", "contradicts"],
  ["golden", "schema", "relates_to"],
  ["hybrid", "chunk", "mentions"],
  ["atomic", "oneidea", "relates_to"],
  ["pyramid", "oneidea", "prerequisite_of"],
  ["coldread", "cut", "prerequisite_of"],
  ["jtbd", "interview", "prerequisite_of"],
  ["northstar", "guardrail", "prerequisite_of"],
  ["aha", "churn", "contradicts"],
  ["local", "eventlog", "prerequisite_of"],
  ["resurface", "spaced", "relates_to"],
  ["ownwords", "atomic", "prerequisite_of"],
  // 跨树引用：知识管理里的"本地优先"引自产品方法论
  ["local", "tool", "derived_from"],
];

async function findIdByTitle(title) {
  const s = await fetch(`${BASE}/api/search?q=${encodeURIComponent(title)}`).then((x) => x.json());
  const hit = s.hits.find((h) => h.node.title === title);
  return hit?.node.id || null;
}

async function createNode(n, parentId, ids) {
  try {
    const r = await post("/api/nodes", {
      title: n.title,
      body_md: n.body,
      // 演示数据也走真实形状：raw_text 是这条经验的原始记录，body_md 是给人读的那份。
      // 这里两者内容相同（人工录入本来就整理过），重点是让详情页的「原始数据」有东西可展开。
      raw_text: n.raw || n.body,
      level: parentId ? 0 : n.level,
      status: "active",
      origin: "human",
      parentId: parentId || undefined,
    });
    ids[n.key] = r.id;
    for (const t of n.tags || []) {
      try {
        await post(`/api/nodes/${r.id}/tags`, { tag: t });
      } catch {
        /* 标签重复 */
      }
    }
    console.log("  +", "  ".repeat(parentId ? 1 : 0) + n.title);
    return r.id;
  } catch (e) {
    const id = await findIdByTitle(n.title);
    if (id) {
      ids[n.key] = id;
      console.log("  = 已存在", n.title);
      return id;
    }
    console.log("  ! 失败", n.title, e.message);
    return null;
  }
}

async function walk(n, parentId, ids) {
  const id = await createNode(n, parentId, ids);
  if (!id) return;
  for (const c of n.children || []) {
    await walk({ level: 0, ...c }, id, ids);
  }
}

async function main() {
  const ids = {};

  console.log("—— 建领域树 ——");
  for (const t of TREES) {
    await walk(t, null, ids);
    console.log("");
  }

  console.log("—— 建跨树引用（非 part_of）——");
  let ok = 0;
  for (const [a, b, rel] of LINKS) {
    if (!ids[a] || !ids[b]) {
      console.log("  ? 跳过", a, b, "(节点缺失)");
      continue;
    }
    try {
      await post("/api/edges", {
        src_id: ids[a],
        dst_id: ids[b],
        rel,
        origin: "human",
        status: "active",
      });
      ok++;
    } catch {
      /* 重复或非法 */
    }
  }
  console.log(`  建立 ${ok} 条`);

  console.log("\n—— 造待确认（模拟 agent 刚读过，正在等用户点头）——");
  const inboxTexts = [
    "分层记忆设计：短期（会话内）、中期（项目级）、长期（跨项目）。不同层的检索策略不同，短期靠全量、中期靠摘要、长期靠索引。这是上下文压缩的延伸。",
    "为什么 AI 提议要人确认：自动建图的信噪比在长期使用中必然崩塌。节点重复、边泛滥、关系词表失控。只有人能判断「这两个东西是不是一回事」。",
  ];
  for (const text of inboxTexts) {
    const r = await post("/api/capture", { items: [{ kind: "text", text }] });
    const id = r.results?.[0]?.nodeId;
    const sug = r.results?.[0]?.suggestion;
    console.log("  +", id, "建议放到「" + (sug?.parentTitle ?? "（无）") + "」", sug?.reason || "");
  }

  const [boot, trees] = await Promise.all([
    fetch(`${BASE}/api/bootstrap`).then((r) => r.json()),
    fetch(`${BASE}/api/trees`).then((r) => r.json()),
  ]);
  console.log("\n最终 stats:", JSON.stringify(boot.stats));
  console.log("树:", trees.trees.map((t) => `${t.title}(${t.size})`).join(" · "));
  console.log("未归类:", trees.looseTotal);
}

main().catch((e) => {
  console.error("seed 失败:", e.message);
  process.exit(1);
});
