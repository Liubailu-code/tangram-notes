// 中文检索的切分策略（对应 ADR 里的"FTS5 中文"硬约束）
//
// 实测结论（Node 22 / SQLite 3.50.4）：
//   - unicode61 会把一整段连续 CJK 当成一个 token → "林晚秋来了" 搜 "林" 零命中
//   - trigram 能子串匹配，但查询 < 3 字符恒零召回 → 所有两字词全废
//   - 折中方案：写入时在 CJK 字符之间插空格（单字一个 token），
//     查询时同样切成单字并包成 FTS5 短语 → 等价子串匹配，且 <3 字符也能命中。
// 代价：索引体积约 3×。对本地知识库完全可接受。

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const WORD = /[\p{L}\p{N}]/u;

/** 写入侧：CJK 每个字符前后加空格，其余原样（保留英文单词完整） */
export function segmentForIndex(text) {
  if (!text) return "";
  let out = "";
  for (const ch of String(text)) {
    if (CJK.test(ch)) out += ` ${ch} `;
    else out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** 查询侧：CJK 单字成 token，ASCII/数字连续段保持整词 */
export function queryTokens(text) {
  const tokens = [];
  let buf = "";
  for (const ch of String(text || "")) {
    if (CJK.test(ch)) {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      tokens.push(ch);
    } else if (WORD.test(ch) && !CJK.test(ch)) {
      buf += ch;
    } else if (buf) {
      tokens.push(buf);
      buf = "";
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/**
 * 把用户输入转成 FTS5 MATCH 表达式。
 * 默认「整串短语」匹配（等价 substring）；tokens 为空格分隔的多词时按 AND 处理。
 * 引号内双引号需要转义成 "" 这是 FTS5 的规定。
 */
export function buildMatchExpr(raw) {
  const parts = String(raw || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((chunk) => {
      const toks = queryTokens(chunk);
      if (!toks.length) return null;
      return '"' + toks.join(" ").replace(/"/g, '""') + '"';
    })
    .filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}
