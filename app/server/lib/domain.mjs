// 领域类型与受控词表 —— 零 IO，全部可单测
// 对应 docs/adr/0005（受控关系词表）与 docs/architecture.md §5

/** 受控关系词表。AI 只能从这里选，词表外的值一律拒收（不做模糊映射）。 */
export const RELS = {
  relates_to: { directed: false, zh: "相关", color: "#8b93a7" },
  part_of: { directed: true, zh: "属于", color: "#5b8def" },
  causes: { directed: true, zh: "导致", color: "#e8734a" },
  contradicts: { directed: false, zh: "冲突", color: "#d9534f" },
  example_of: { directed: true, zh: "示例", color: "#33a17a" },
  prerequisite_of: { directed: true, zh: "前置", color: "#9b6dd6" },
  derived_from: { directed: true, zh: "衍生自", color: "#c9a227" },
  mentions: { directed: true, zh: "提及", color: "#6f7787" },
};

export const REL_NAMES = Object.keys(RELS);

export function isValidRel(rel) {
  return Object.prototype.hasOwnProperty.call(RELS, rel);
}

export const NODE_KINDS = ["note", "source", "concept", "question"];
export const NODE_LEVELS = [0, 1, 2]; // 0 原子 / 1 主题 / 2 领域

/**
 * 树的标记色：受控调色板，不是任意 HEX。
 *
 * 为什么受控：任意 HEX 一定会出现"浅色下能看、深色下糊掉"的组合，而颜色是拿来
 * 区分层级的辅助信息，不该变成需要用户自己校验对比度的负担（Tana 的取色器是
 * 另一种取舍，它有专业调色 UI 兜底）。8 色足够区分 8 棵领域树，再多就得靠名字。
 *
 * 语义只到"这是一摊"。深度 >= 2 的节点继承父色，不在库里展开 —— 继承是渲染层
 * 的事，库里存"谁被显式上过色"这一个事实。
 */
export const NODE_COLORS = {
  slate: { zh: "石墨", hex: "#64748b" },
  blue: { zh: "靛蓝", hex: "#3b6ef5" },
  teal: { zh: "青碧", hex: "#0f8b8d" },
  green: { zh: "松绿", hex: "#3f8f5b" },
  amber: { zh: "琥珀", hex: "#b7791f" },
  orange: { zh: "赤陶", hex: "#c2603a" },
  rose: { zh: "玫红", hex: "#b3486b" },
  purple: { zh: "紫藤", hex: "#7c5cbf" },
};
export const NODE_COLOR_KEYS = Object.keys(NODE_COLORS);

export function isValidColor(c) {
  return c == null || c === "" || Object.prototype.hasOwnProperty.call(NODE_COLORS, c);
}
export const NODE_STATUS = ["inbox", "active", "archived"];
export const EDGE_STATUS = ["candidate", "active", "rejected"];
export const ASSET_ROLES = ["primary", "supporting", "thumb", "ocr_pre"];

export class DomainError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function assert(cond, code, msg, details) {
  if (!cond) throw new DomainError(code, msg, details);
}

export function normalizeTitle(t) {
  return String(t || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** 实体消解的粗糙版：归一化标题完全相等即视为同一候选。真实实现应加 embedding。 */
export function titleKey(t) {
  return normalizeTitle(t).replace(/[\s\-_·。，,.]/g, "");
}

export function validateNodeDraft(d) {
  assert(d && typeof d === "object", "invalid", "节点数据缺失");
  assert(String(d.title || "").trim().length > 0, "invalid", "标题不能为空");
  assert(String(d.title).length <= 200, "invalid", "标题过长（>200）");
  assert(NODE_KINDS.includes(d.kind || "note"), "invalid", `未知节点类型：${d.kind}`, {
    allowed: NODE_KINDS,
  });
  const level = Number(d.level ?? 0);
  assert(NODE_LEVELS.includes(level), "invalid", `未知层级：${d.level}`, { allowed: NODE_LEVELS });
  const status = d.status || "inbox";
  assert(NODE_STATUS.includes(status), "invalid", `未知状态：${d.status}`, { allowed: NODE_STATUS });
  const raw = String(d.raw_text || "");
  const color = d.color == null || d.color === "" ? null : String(d.color);
  assert(isValidColor(color), "invalid", `未知标记色：${d.color}`, { allowed: NODE_COLOR_KEYS });
  return {
    kind: d.kind || "note",
    is_folder: d.isFolder === true ? 1 : 0,
    level,
    title: String(d.title).trim(),
    // body_md 是"给人读的那一份"。没给就从原文兜底，否则树里点开会是空白。
    body_md: String(d.body_md ?? raw ?? ""),
    raw_text: raw,
    color,
    status,
    origin: d.origin || "human",
    confidence: d.confidence == null ? null : Number(d.confidence),
  };
}

export function validateEdgeDraft(d) {
  assert(d && typeof d === "object", "invalid", "边数据缺失");
  assert(String(d.src_id || ""), "invalid", "src_id 不能为空");
  assert(String(d.dst_id || ""), "invalid", "dst_id 不能为空");
  assert(d.src_id !== d.dst_id, "invalid", "不支持自环边");
  assert(isValidRel(d.rel), "invalid_rel", `关系类型不在受控词表内：${d.rel}`, {
    allowed: REL_NAMES,
  });
  const status = d.status || "candidate";
  assert(EDGE_STATUS.includes(status), "invalid", `未知边状态：${d.status}`);
  // AI 永不可直接写 active —— 硬校验，不是约定
  if (d.origin === "ai" && status === "active") {
    throw new DomainError("ai_cannot_activate", "AI 产出只能作为候选边，不能直接生效");
  }
  const directed = RELS[d.rel].directed;
  let { src_id: src, dst_id: dst } = d;
  // 无向边按 id 字典序归一化，避免 A→B / B→A 各存一条
  if (!directed && src > dst) [src, dst] = [dst, src];
  return {
    src_id: src,
    dst_id: dst,
    rel: d.rel,
    directed: directed ? 1 : 0,
    weight: Number(d.weight ?? 1),
    status,
    origin: d.origin || "human",
    confidence: d.confidence == null ? null : Number(d.confidence),
  };
}

export function validateCaption(c) {
  if (c == null) return null;
  const s = String(c).trim();
  assert(s.length <= 500, "invalid", "图注过长（>500）");
  return s || null;
}
