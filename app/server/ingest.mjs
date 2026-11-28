// 摄取管线（application 层）
//
// 产品主线（见 ADR-0009）：
//   1. 用户把图片/文字经验丢进来  → 工作台只负责"存原始数据"（raw_text + 资产，永不覆盖）
//   2. agent 判断该放哪棵树        → suggestHome()，产出建议而不是直接落库
//   3. 用户勾了"帮我总结"才总结     → summarize()，产出纯 Markdown，写进 body_md
//   4. 树里展示的是总结，原文与图留在节点详情
//
// 关键分界：抽取（结构化）与总结（写作）是两条不同的模型调用。
// 不勾选总结时，body_md 就退化为原文，节点照样可用、可搜、可归类。

import { REL_NAMES, RELS } from "./lib/domain.mjs";
import { segmentForIndex } from "./lib/fts.mjs";
import { embedText } from "./search.mjs";
import { EXTRACT_SCHEMA, RELATE_SCHEMA, SUMMARY_SCHEMA, HOME_SCHEMA } from "./llm.mjs";
import { KNOWLEDGE_FOCUS_RULES } from './notes/knowledge-focus.mjs';

let gatewayRef = null;
export function bindGateway(gw) {
  gatewayRef = gw;
}

export function getGateway() { return gatewayRef; }

export function llmStatus() {
  return gatewayRef ? gatewayRef.status() : { configured: false, mode: "local-only", routes: {} };
}

export function isLlmConfigured() {
  return !!gatewayRef?.configured;
}

const TITLE_SYSTEM =
  "你给知识库里的条目起标题。只依据给定内容，不要编造。标题要短（不超过 24 个字）、" +
  "能让人在树里一眼认出这条记的是什么，不要用「关于…的思考」这种空话。\n" + KNOWLEDGE_FOCUS_RULES;

const SUMMARY_SYSTEM =
  "你把这堆原始材料整理成一份可以长期复用的笔记。" +
  "输出 Markdown，不要输出 JSON，不要用一级标题（树里已经有标题了）。" +
  "要求：开头两三句讲清这条经验在说什么；然后分点写清做法/判断标准/边界条件；" +
  "与知识主题相关的具体数字、命令、参数应保留；原文没有的东西一个字都不要加。" +
  "如果原文是手写 OCR，允许你修正明显的错字，但不要改写原意。\n" + KNOWLEDGE_FOCUS_RULES;

const HOME_SYSTEM =
  "你在给知识库做归类。给定一棵已有的领域树（缩进表示层级），" +
  "判断新材料最应该挂在哪里。只输出 JSON。宁可挂到合适的子节点下面，也不要总挂根。" +
  "如果没有合适的，parent_id 用 null（进未归类）。";

/**
 * 取标题。这是一次很便宜的调用，但因为大多数情况下标题就是原文首行，
 * 只有配置了模型才值得问一次；本地兜底直接用首行。
 */
export async function makeTitle({ rawText, caption, profileId } = {}) {
  const text = String(rawText || "").trim();
  const fallback = guessTitle(text || caption);
  if (!gatewayRef?.configured || gatewayRef.resolve?.("extract",profileId)?.id === "local") return { title: fallback, via: "local" };
  try {
    const r = await gatewayRef.run({
      task: "extract",
      profileId,
      input: `图注：${caption || "（无）"}\n\n原文：\n---\n${text.slice(0, 4000)}\n---`,
      system: TITLE_SYSTEM,
      schema: EXTRACT_SCHEMA,
    });
    const t = String(r.data?.title || "").trim();
    return { title: t ? t.slice(0, 60) : fallback, via: r.via };
  } catch {
    return { title: fallback, via: "local" };
  }
}

/**
 * 生成总结（用户勾选才调用）。
 * 返回纯 Markdown —— 不含"OCR 原文"块，原文在 nodes.raw_text 里，不混进正文。
 */
export async function summarizeNode({ rawText, imageBase64, mime, caption, existingMd, profileId } = {}) {
  const text = String(rawText || "").trim();
  if (!text && !imageBase64) throw new Error("没有可总结的内容");

  const prompt =
    `图注：${caption || "（无）"}\n\n` +
    (text ? `原始材料：\n---\n${text.slice(0, 12000)}\n---\n\n` : "") +
    (existingMd ? `之前的笔记供参考：只保留有原始材料依据且与学习主题相关的事实；筛除其中的界面杂项。\n---\n${existingMd.slice(0, 4000)}\n---\n\n` : "") +
    `请整理成 Markdown 笔记。`;

  if (!gatewayRef?.configured || gatewayRef.resolve?.("summarize",profileId)?.id === "local") {
    return { markdown: localSummary(text), via: "local", model: null };
  }
  const r = await gatewayRef.run({
    task: "summarize",
    profileId,
    input: prompt,
    system: SUMMARY_SYSTEM,
    schema: SUMMARY_SCHEMA,
    images: imageBase64 ? [{ mime, base64: imageBase64 }] : [],
  });
  const d = r.data || {};
  const markdown = String(d.markdown || d.summary || "").trim();
  if (!markdown) throw new Error("模型没有返回内容");
  return { markdown, via: r.via, model: r.model || null };
}

/** 本地兜底总结：把原文按行整理成条目，不假装懂语义 */
function localSummary(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return "";
  const head = lines[0];
  const rest = lines.slice(1);
  const out = [`${head}。`];
  if (rest.length) {
    out.push("");
    for (const l of rest.slice(0, 12)) out.push(`- ${l.replace(/^[-*·]\s*/, "")}`);
  }
  out.push("");
  out.push("> 这条是按原文行整理的，没有经过模型改写。配置模型后可以生成更好的总结。");
  return out.join("\n");
}

function guessTitle(text) {
  const first = String(text || "").replace(/\s+/g, " ").trim().slice(0, 40);
  return first || "未命名笔记";
}

/**
 * 判断该挂到哪棵树的哪个节点下。
 *
 * 这里刻意做成"建议"而不是"直接写"：用户在确认页看到建议，可以改。
 * 返回 {parentId, rootId, reason, confidence}；parentId=null 表示未归类。
 */
export async function suggestHome(db, { rawText, title, profileId } = {}) {
  const text = `${title || ""}\n${String(rawText || "").slice(0, 4000)}`.trim();
  if (!text) return { parentId: null, rootId: null, reason: "没有内容可判断", confidence: 0, via: "local" };

  // 取现有树：根 = 无 active part_of 父边的节点，且必须有孩子（才是"树"）
  const roots = db
    .prepare(
      `SELECT n.id, n.title, n.level FROM nodes n
        WHERE n.deleted_at IS NULL AND n.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM edges e WHERE e.src_id = n.id AND e.rel = 'part_of'
              AND e.status = 'active' AND e.deleted_at IS NULL)
          AND EXISTS (
            SELECT 1 FROM edges e WHERE e.dst_id = n.id AND e.rel = 'part_of'
              AND e.status = 'active' AND e.deleted_at IS NULL)
        ORDER BY n.updated_at DESC LIMIT 20`
    )
    .all();
  if (!roots.length) return { parentId: null, rootId: null, reason: "还没有任何领域树", confidence: 0, via: "local" };

  const outline = roots.map((r) => {
    const kids = db
      .prepare(
        `SELECT c.id, c.title, c.level FROM edges e JOIN nodes c ON c.id = e.src_id
          WHERE e.dst_id = ? AND e.rel = 'part_of' AND e.status = 'active' AND e.deleted_at IS NULL
            AND c.deleted_at IS NULL ORDER BY c.updated_at DESC LIMIT 30`
      )
      .all(r.id);
    const lines = [`- ${r.title}  [id=${r.id}]`];
    for (const k of kids) {
      lines.push(`  - ${k.title}  [id=${k.id}]`);
      const gk = db
        .prepare(
          `SELECT c.id, c.title FROM edges e JOIN nodes c ON c.id = e.src_id
            WHERE e.dst_id = ? AND e.rel = 'part_of' AND e.status = 'active' AND e.deleted_at IS NULL
              AND c.deleted_at IS NULL ORDER BY c.updated_at DESC LIMIT 20`
        )
        .all(k.id);
      for (const g of gk) lines.push(`    - ${g.title}  [id=${g.id}]`);
    }
    return lines.join("\n");
  });

  if (gatewayRef?.configured && gatewayRef.resolve?.("relate",profileId)?.id !== "local") {
    try {
      const r = await gatewayRef.run({
        task: "relate",
        profileId,
        input: `材料：\n---\n${text}\n---\n\n现有领域树：\n${outline.join("\n")}`,
        system: HOME_SYSTEM,
        schema: HOME_SCHEMA,
      });
      const d = r.data || {};
      const pid = d.parent_id === null || d.parent_id === undefined ? null : String(d.parent_id);
      // 模型编造 id 时不要信任它，退回未归类
      if (pid && !db.prepare(`SELECT 1 FROM nodes WHERE id = ? AND deleted_at IS NULL`).get(pid)) {
        return { parentId: null, rootId: null, reason: "模型给了不存在的节点", confidence: 0, via: "local" };
      }
      const p = pid ? db.prepare(`SELECT title FROM nodes WHERE id = ?`).get(pid) : null;
      return {
        parentId: pid,
        parentTitle: p?.title || null,
        rootId: pid ? await rootOf(db, pid) : null,
        reason: String(d.reason || ""),
        confidence: typeof d.confidence === "number" ? d.confidence : 0.5,
        via: r.via,
      };
    } catch (e) { throw e; }
  }

  // 本地兜底：用字符重合度在根 + 一级子节点里挑最像的
  const cands = [];
  for (const r of roots) {
    cands.push({ id: r.id, title: r.title });
    const kids = db
      .prepare(
        `SELECT c.id, c.title FROM edges e JOIN nodes c ON c.id = e.src_id
          WHERE e.dst_id = ? AND e.rel = 'part_of' AND e.status = 'active' AND e.deleted_at IS NULL
            AND c.deleted_at IS NULL LIMIT 50`
      )
      .all(r.id);
    for (const k of kids) cands.push({ id: k.id, title: k.title });
  }
  let best = null;
  for (const c of cands) {
    const s = charOverlap(text, c.title);
    if (!best || s > best.score) best = { ...c, score: s };
  }
  if (!best || best.score < 0.12) {
    return { parentId: null, rootId: null, reason: "没有足够相似的主题", confidence: 0, via: "local" };
  }
  return {
    parentId: best.id,
    parentTitle: best.title,
    rootId: await rootOf(db, best.id),
    reason: `和「${best.title}」的字面重合度最高`,
    confidence: Number(Math.min(0.9, best.score).toFixed(2)),
    via: "local",
  };
}

/** 从任意节点往上走，找到它所属那棵树的根 */
export async function rootOf(db, nodeId) {
  const parentOf = db.prepare(
    `SELECT dst_id FROM edges WHERE src_id = ? AND rel = 'part_of'
       AND status = 'active' AND deleted_at IS NULL LIMIT 1`
  );
  let cur = String(nodeId);
  const seen = new Set();
  for (let i = 0; i < 64; i++) {
    if (seen.has(cur)) return cur;
    seen.add(cur);
    const r = parentOf.get(cur);
    if (!r) return cur;
    cur = r.dst_id;
  }
  return cur;
}

/**
 * 关联候选：只产 candidate 边，rel 必须在受控词表内（ADR-0005）。
 * ADR-0008 之后这条不再是主流程的一环，只在详情页作为"相关"展示。
 */
export function relatedCandidates(db, newNodeId, text, { limit = 5 } = {}) {
  const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(newNodeId);
  if (!node) return [];
  const others = db
    .prepare(
      `SELECT id, title, body_md FROM nodes
        WHERE id <> ? AND deleted_at IS NULL AND status <> 'archived'
        ORDER BY updated_at DESC LIMIT 200`
    )
    .all(newNodeId);
  if (!others.length) return [];

  const qv = embedText(`${node.title} ${text}`);
  const scored = [];
  for (const o of others) {
    const ov = embedText(`${o.title} ${o.body_md}`);
    let dot = 0;
    for (let i = 0; i < qv.length; i++) dot += qv[i] * ov[i];
    const overlap = charOverlap(node.title, o.title);
    const score = 0.65 * dot + 0.35 * overlap;
    if (score > 0.16) scored.push({ id: o.id, title: o.title, score });
  }
  scored.sort((a, b) => b.score - a.score);

  return scored.slice(0, limit).map((s) => ({
    id: s.id,
    rel: pickRel(node.title + text, s.title),
    confidence: Number(Math.min(0.95, s.score).toFixed(2)),
  }));
}

/** 词表内挑一个：规则版，模拟模型的输出约束 */
function pickRel(text, otherTitle) {
  const t = String(text || "");
  const o = String(otherTitle || "");
  if (/前提|前置|基础|先学|入门/.test(t + o)) return "prerequisite_of";
  if (/示例|例子|案例|比如/.test(t + o)) return "example_of";
  if (/导致|因此|所以|结果/.test(t + o)) return "causes";
  if (/相反|冲突|矛盾|但是/.test(t + o)) return "contradicts";
  if (/来自|来源|摘|参考|改编/.test(t + o)) return "derived_from";
  if (/属于|组成|部分|章节/.test(t + o)) return "part_of";
  if (o && t.includes(o)) return "mentions";
  return "relates_to";
}

function charOverlap(a, b) {
  const A = new Set([...String(a)].filter((c) => /[\u4e00-\u9fff\w]/.test(c)));
  const B = new Set([...String(b)].filter((c) => /[\u4e00-\u9fff\w]/.test(c)));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const c of A) if (B.has(c)) n++;
  return n / Math.min(A.size, B.size);
}

/** 实体消解提示：标题归一化相等或高度相似 */
export function dedupeHints(db, title) {
  const key = String(title || "").toLowerCase().replace(/[\s\-_·。，,.]/g, "");
  if (!key) return [];
  const rows = db.prepare(`SELECT id, title FROM nodes WHERE deleted_at IS NULL`).all();
  return rows
    .filter((r) => String(r.title).toLowerCase().replace(/[\s\-_·。，,.]/g, "") === key)
    .map((r) => ({ id: r.id, title: r.title }));
}

/** 供搜索/关联用的索引文本：标题 + 正文 + 原文 + 图注都要能搜到 */
export function indexText(node) {
  return segmentForIndex(
    `${node.title} ${node.body_md} ${node.raw_text || ""} ${node.asset_captions || ""}`
  );
}

export { REL_NAMES, RELS };
