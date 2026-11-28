# 本地优先网状知识管理：成熟产品的工程惯例

## A. 节点分层与渲染阈值

**惯例**：不做「一张全图」，做三档视图——global（诊断用）、local（固定 depth 1–2 + 方向/类型过滤）、列表/大纲。渲染技术分档：<50 静态、50–1k SVG（D3/Cytoscape）、1k–10k Canvas（Sigma）、>10k WebGL。真正的上限不是渲染器而是**可读性**（几百个可见节点）。

- 事实：Obsidian 官方论坛维护者称「not a hard limit but the performance of graph view degrades... I don't think anything above 25K files is practical」——[forum.obsidian.md](https://forum.obsidian.md/t/obsidian-graph-view-doesnt-work-for-a-large-vault/106287/5)
- 事实：Obsidian 图视图是 PIXI.js/WebGL 画在 canvas 上，插件 speed-graph（25,300 notes/59,867 links 首屏 0.35s）、[fast-graph](https://github.com/jkraccoon/obsidian-fast-graph)（20,000 nodes ~75FPS）沿用同一路线——[Arch FS#79200](https://bugs.archlinux.org/task/79200)、[speed-graph](https://github.com/jrayas/speed-graph)
- 事实：通用分档表与「human legibility caps near a few hundred visible nodes」——[digitalrelics.uk](https://digitalrelics.uk/posts/data-visualisation/visualise-networks-web)（非权威，二手）

## B. 图片卡片：原图是本体，文本是派生

**惯例**：图片不是「节点上的缩略图属性」，而是一等对象：独立 id、独立元数据、可被多条边引用；OCR 文本挂在同一对象下作为派生字段/子块，**永不回写进原图**。UI 上常见「左原图 / 右文本（或高亮列表）」双栏，而不是把 OCR 塞进图注。

- 事实：Heptabase 卡片是内容本体、白板只「显示」不「拥有」，卡片类型含 image/PDF/video/audio；CLI 里图片必须用 `imageCard`、PDF 用 `pdfCard`，误用 `card` 直接渲染 "Invalid card"——[support.heptabase.com](https://support.heptabase.com/en/articles/14715462-heptabase-cli)
- 事实：Heptabase PDF Parser 点 Parse 后抽文字/表格/公式/图片存成干净 Markdown，支持扫描件 OCR，可按页区间复制或问答并回链；官网示例是「书页与解释卡片并排」——[wiki.heptabase.com](https://wiki.heptabase.com/newsletters/page/8)、[maomu.com](https://maomu.com/p/heptabase-com)
- 事实：Logseq 把 PDF 标注存成块，带 `:logseq.property.pdf/hl-page`、`:logseq.property.pdf/hl-value`，区域标注另存截图——[deepwiki/logseq](https://deepwiki.com/logseq/logseq/9.2-versioning)

**推断**：「图文并排」没有跨产品统一标准；可照抄的是「同 id 双栏 + 高亮/段落锚点回链」，而不是固定比例分栏。

## C. AI 建议 → 人确认：proposal 队列 + 逐条走查

**惯例**：AI 永不直改内容，只产出 proposal（Create/Update/Delete 三类，Update 给 diff）。队列形态 = inline card 挂在产生它的消息上 + 一个「待你处理」总面板；确认粒度三层：逐条（上一/下一条快捷键，处理完自动跳下一条）、按组、Accept All。删除永远单独确认。

- 事实：Tana 官方「AI in Tana never changes your content ... without your approval」，proposal 分 To be created / To be updated（diff）/ To be deleted（预览），带 previous/next chevrons 逐个走查、Accept All、部分失败按 blocked/stale/will-retry 着色；「Updates, deletes, and space changes always require approval」——[tana.inc](https://tana.inc/learn/features/proposals)
- 事实：Heptabase Inbox（v1.58）把所有新卡先落收集箱，再打标签/放白板/勾选完成——[startandkeep.com](https://startandkeep.com/heptabase-inbox-v158-tutorial/)

**推断**：demo 用「J/K 上下 + A 接受 + X 拒绝 + Shift+A 全接受」，拒绝即前移，比弹窗确认更接近成熟产品手感。

## D. Markdown 导出产物

**惯例**：frontmatter 放**身份与来源**（id、type、status、created/updated、tags、aliases、source），不放正文；关系用 wikilink 列表属性表达（`related: ["[[X]]"]`），关系类型靠**属性名**区分；资产统一进 `assets/` 用相对路径引用。一篇一文件、文件名即标题。

- 事实：JSON Canvas 1.0 的 `.canvas` 是 JSON，节点 type ∈ text/file/link/group，file 节点带路径 + `subpath`（`#` 开头指向 heading/block），边有 fromSide/toSide/label/color——[jsoncanvas.org](https://jsoncanvas.org/spec/1.0/)
- 事实：Obsidian vault 即纯 Markdown 目录，配置在 `.obsidian/`（app.json/workspace.json/plugins/<id>/data.json）——[obsidian.md/help](https://obsidian.md/help/data-storage)
- 事实：Logseq 文件版 `journals/`+`pages/`+`assets/`，页属性 `key:: value` 导出转 YAML frontmatter，assets 打包后改相对路径——[logseq-to-obsidian](https://pypi.org/project/logseq-to-obsidian/0.2.0/)

## E. SQLite 存图 + 递归 CTE + FTS5 中文

**Schema 惯例**：`nodes(id TEXT PK, kind, title, body_md, created_at, updated_at)` + `edges(id, src, dst, rel_type, provenance, weight)`，`UNIQUE(src,dst,rel_type,provenance)`；边必须有 provenance。FTS5 用 external-content 表 + 触发器同步。

- 事实：多跳用 recursive CTE，`UNION`（非 `UNION ALL`）在 (node, depth) 去重可断环——[go-sqlite-graph](https://pkg.go.dev/github.com/justintout/go-sqlite-graph)
- 事实（重要教训）：beads 把环检测从递归 CTE 改成应用层 DFS + 一次载入邻接表，500 节点/2500 边从 >120s 降到 1.6ms，因「带完整路径的环检测」在 SQL 里是 O(2^n)——[beads#775](https://github.com/gastownhall/beads/pull/775)
- 事实：`unicode61` 把整段连续 CJK 当一个 token（「林晚秋来了」搜「林」零命中）；`trigram` 能子串但**查询 <3 字符恒零召回**（两字词全废）；外部分词器要带词典/原生绑定。可行折中：写入前在相邻汉字间插 `\u0001`，查询侧同样切片并包成 FTS5 短语，等价子串匹配，代价库体积≈3×——[设计思路](https://github.com/sarsgy-wenjian/dsh-session-query-cjk/blob/ecbe38928e1c6aad6798dc5a6670af01a89051e9/docs/%E8%AE%BE%E8%AE%A1%E6%80%9D%E8%B7%AF.md)、[sqlite 论坛 unigram 提案](https://www.sqlite.org/forum/forumpost/8aa56de38d)、[fts5_cjk bigram 实现](https://github.com/boltzmannlabs/agent-scientist/blob/main/native/fts5_cjk/fts5_cjk.c)
- 事实：MoleWikiGraph 用「jieba 分词 + FTS5 预分词」；hyphae 用 FTS5 + BM25、无 embedding，索引可重建——[pypi](https://pypi.org/project/molewikigraph/0.1.0/)、[hyphae](https://pkg.go.dev/m31labs.dev/hyphae@v0.1.7)

**推断**：demo 阶段选「CJK 单字切分 + 短语查询」最省事；别上 trigram（两字词全丢），也别为 demo 绑原生分词器。

## F. 同步：per-object DAG + per-path LWW 是主流

**现状**：CRDT/OT 之争已结束，分歧在「同步边界」。图类产品选**按对象分 DAG 的 op log**（不是整库 CRDT）：每个对象一条 change 链，冲突在字段级 LWW 收敛。

- 事实：Anytype any-sync 对象是 CRDT DAG，change 带 `prevIds` + 按 dotted path 的 `$set/$unset/$inc/$addToSet/$pull/delete`；合并规则 `if op.versionId > record._ver[path]: apply else: drop`（按 path 而非按 record，故并发改不同字段都保留）；`delete` 绝对胜出、tombstone 粘性——[docs.any.org](https://docs.any.org/understanding/crdt-and-consistency.html)
- 事实：Obsidian Sync 对 Markdown 用 diff-match-patch 合并，**其他文件（含 .canvas）last-writer-wins**——[obsidian.md/help/sync](https://obsidian.md/help/sync/troubleshoot)
- 事实：任何 Markdown 读写接口都做了「服务端匹配 oldText」以避免读改写竞态，错误码 `no_match`/`ambiguous_match`/`overlapping_edits`——[docs.any.org](https://docs.any.org/database/markdown-import-export.html)

**推断**：图结构（边）天然适合集合语义（`$addToSet`/`$pull`）而非整表覆盖；节点正文才需要文本合并。

## 对本项目的 5 条建议

1. 图用 Canvas 2D（非 WebGL、非 SVG 全家桶）渲染，并把可见节点硬顶在 300（local）/2,000（global）两档，超限自动折叠成社区簇而不是降帧。
2. 图片单独建 `assets` 表存原图路径 + 派生 `ocr_text`，UI 用「左原图 / 右 OCR 高亮」双栏且共享同一 node id，不要把 OCR 写进 caption。
3. AI 产出统一走 `proposals` 表（op/目标 id/diff/status），配 J/K/A/X 键盘流与 Shift+A 全接受，删除单独二次确认。
4. FTS5 用 external-content 表 + `sanitizeFtsText()` 单字切分 + 短语查询，而不是 trigram 或 jieba。
5. 同步层先只做「单机 SQLite + 导出 Markdown」，字段级 `updated_at` 留位给 per-path LWW；不要一上来就接 Yjs——图结构的冲突粒度是边不是文本文档。
