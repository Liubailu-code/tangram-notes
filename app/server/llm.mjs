// ModelGateway：调用方只说 "我要做 ocr/extract/relate/embed/summarize"，
// task -> provider/model 的映射放在配置里（ADR-0001 / §9）。
// 业务代码里永远不出现模型名。
//
// 这个 demo 默认走 BYOK：没有配置 key 时进入 local-only 模式，
// 由本地 OCR + 规则抽取顶上，整条链路照样能跑通 —— 这本身就是
// "gateway 可替换" 的证明：上层 application 代码一行没变。

import { REL_NAMES } from "./lib/domain.mjs";
export { ModelGateway } from "./models.mjs";

/**
 * 本地兜底：没有 key 时也要让整条链路真实跑通。
 * 这里刻意做得"诚实"——它是规则，不是模型；UI 会标注 via=local。
 */
export function localFallback(task, req) {
  const text = String(req.input || "");
  switch (task) {
    case "extract": {
      const lines = text.split(/\n/).map((l) => l.trim()).filter(Boolean);
      const title = (lines[0] || "未命名笔记").slice(0, 60);
      const bullets = lines.slice(1).filter((l) => l.length > 1).slice(0, 7);
      return {
        title,
        summary: bullets.slice(0, 2).join("；") || title,
        points: bullets,
        tags: guessTags(text),
        kind: /[?？]/.test(title) ? "question" : "note",
        level: 0,
        confidence: 0.45,
      };
    }
    case "relate":
      return { edges: [], parent_id: null, reason: "", confidence: 0 };
    case "summarize":
      return { markdown: text.slice(0, 120) };
    case "ocr":
      return { text };
    default:
      return {};
  }
}

function guessTags(text) {
  const pool = ["Agent", "Prompt", "RAG", "设计", "产品", "架构", "数据库", "前端", "模型", "评测"];
  const t = String(text || "").toLowerCase();
  return pool.filter((p) => t.includes(p.toLowerCase())).slice(0, 4);
}

/** 给 application 层用的抽取 schema 描述（也是 prompt 的一部分） */
export const EXTRACT_SCHEMA = {
  type: "object",
  required: ["title", "summary", "points", "tags"],
  properties: {
    title: { type: "string", description: "不超过 40 字的标题，忠实于原文" },
    summary: { type: "string", description: "一到两句话的核心观点" },
    points: { type: "array", items: { type: "string" }, description: "3-7 条要点，每条一句话" },
    tags: { type: "array", items: { type: "string" } },
    kind: { enum: ["note", "source", "concept", "question"] },
    level: { enum: [0, 1, 2] },
    confidence: { type: "number" },
  },
};

export const RELATE_SCHEMA = {
  type: "object",
  required: ["edges"],
  properties: {
    edges: {
      type: "array",
      items: {
        type: "object",
        required: ["target_id", "rel", "confidence"],
        properties: {
          target_id: { type: "string" },
          rel: { enum: REL_NAMES },
          confidence: { type: "number" },
        },
      },
    },
  },
};

/**
 * 总结：输出的是 Markdown 正文，不是结构化字段。
 * 故意包一层对象（而不是裸字符串），因为多数 OpenAI-compatible 接口在
 * response_format=json_object 下要求顶层必须是 object。
 */
export const SUMMARY_SCHEMA = {
  type: "object",
  required: ["markdown"],
  properties: {
    markdown: {
      type: "string",
      description: "整理后的 Markdown 正文；不要包含一级标题；不要包含原文的逐字复制块",
    },
  },
};

/** 归类建议：只允许挂在已存在的节点下，或者 null（未归类） */
export const HOME_SCHEMA = {
  type: "object",
  required: ["parent_id", "reason"],
  properties: {
    parent_id: {
      type: ["string", "null"],
      description: "最合适的父节点 id（必须来自给定清单）；没有合适的就 null",
    },
    reason: { type: "string", description: "一句话说明为什么挂这里" },
    confidence: { type: "number" },
  },
};
