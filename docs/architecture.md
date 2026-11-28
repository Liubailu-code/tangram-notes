# 架构设计：本地优先的多领域知识树

> 状态：Draft v4 · 2026-11-25
> v1 的"网状图"主视图已被 [ADR-0008](adr/0008-multi-domain-trees.md) 修正为多领域树；
> v2 的"开发者面板式"详情页已被 [ADR-0009](adr/0009-raw-text-vs-summary.md) 修正为"原始数据 + 总结"两列 + 一条主线；
> v3 的"固定两栏 + 待确认 Tab + 添加弹窗"已被 [ADR-0010](adr/0010-workspace-layout-and-composer.md) 修正为**三栏可调 + 未归类并入侧栏 + 常驻 composer**。
> 范围：v1（单机可用）+ 为云端 SaaS 预留的演进位
> 相关决策：见 `docs/adr/`

---

## 0. 一句话定位

把一张手写笔记照片或一段文字丢进来，原始数据原样存下，agent 判断它该进哪棵树；
用户点头之后，**一份可长期读的总结成为树里的正文，原始图片与原始文字始终挂在它下面**。

三个不可让渡的产品原则（写在最前面，因为它们决定了所有技术选型）：

1. **本地优先（local-first）**：断网可用，数据在用户机器上，可完整导出。
2. **AI 提议、人确认**：AI 永不静默改动结构，也永不覆盖用户提供的原始数据。见 [ADR-0005](adr/0005-ai-proposes-human-confirms.md)、[ADR-0009](adr/0009-raw-text-vs-summary.md)。
3. **唯一真相源是操作日志，不是表**：所有状态变更先成为事件，再投影成可查询的表。见 [ADR-0003](adr/0003-event-log-as-source-of-truth.md)。

> **v2 的定位修正**：用户面对的唯一结构是**树**（一个领域一棵），不是一张无边界的语义图。
> 树在存储层仍然是 `edges(rel='part_of')`——关系型图结构没有消失，只是退到了实现层。
> 因果/矛盾/前置等语义关系保留能力，但不进入主流程。理由见 [ADR-0008](adr/0008-multi-domain-trees.md)。

> **v3 的定位修正**：界面上只保留主线需要的四样东西——**内容进来、放对位置、可选总结、能看原件**。
> 关系词表、置信度、来源、层级、创建/更新时间这些是实现细节，不出现在用户面前。
> 原始数据（`raw_text`）与展示正文（`body_md`）是两列，前者只增不改。理由见 [ADR-0009](adr/0009-raw-text-vs-summary.md)。

> **v4 的定位修正**：v3 的"主线"完全保留，改的是**这条主线在哪几个框里发生**。
> 版面从"顶栏 Tab + 固定两栏"变成**三栏可调**（导航 260 / 主区 / 详情 380，分隔条可拖、可键盘、可双击复位、宽度存 localStorage）；
> 「待确认」不再是一个 Tab，未归类并入侧栏底部；录入从"＋ 添加"弹窗变成主区顶部**常驻的对话框**（图片和文字同放、⌘⏎ 提交、4 步 stepper）。
> 树行固定 26px、缩进前四层 16px 之后 6px、拖到折叠节点上 500ms 自动展开、三段热区。
> 颜色只给树根与一级节点（受控 8 色），收藏进 op log。理由见 [ADR-0010](adr/0010-workspace-layout-and-composer.md)。

---

## 1. 范围与非目标

### v1 范围内
- 图片/文本摄取 → 本地 OCR → **原始数据落 `raw_text`** → agent 建议归类 → 未归类区 → 人工点头入库
- **可选总结**：用户勾选后由 `ModelGateway.run(task='summarize')` 产出 Markdown，写入 `body_md`
- 节点 CRUD、多图挂载（主图/辅图/图注/顺序）、节点合并
- **多领域知识树**：领域列表、树展开/折叠、拖拽挂载到任意树或叶子、防环
- **三栏可调工作台**：导航/主区/详情，宽度可拖可键盘可复位并持久化
- **常驻 composer**：图片与文字同组提交、⌘⏎ 提交、4 步 stepper
- **颜色标记（受控 8 色）与收藏夹**
- 混合检索（全文 + 语义 + 图距离），**原文与总结都进索引**
- **领域树级 Markdown 导出**（含图片文件）
- schema 迁移框架 + 投影重建校验

### v1 明确不做
- 多端同步的服务端实现（只留协议与字段，不写网络代码）
- 协作编辑（正文 CRDT 字段留位，但不接 Yjs）
- 账号体系、支付、多租户
- 移动端
- 云端向量库、云端 OCR
- 导入（只保证导出格式不堵死未来的导入）
- **在界面上暴露关系词表 / 置信度 / 来源 / 层级**（见 ADR-0009）
- **拖拽的同级排序**（数据模型没有 `order_key`，before/after 目前等价于 into，见 §8.3）
- **批量选择 / 多选拖拽 / 历史版本 / 撤销栈**（见 ADR-0010 的"已知没做"）

> 判据：任何 v1 不做的东西，**代价是不能让未来做它的成本翻倍**。这是本方案里所有"预留"的唯一标准。

---

## 2. 分层与模块边界

```
┌───────────────────────────────────────────────────────────┐
│ UI · React + Vite + TS                                    │
│   只渲染与交互。不出现 SQL，不出现 HTTP，不出现 provider 名 │
└───────────────────────┬───────────────────────────────────┘
                        │ typed IPC（tauri-specta 从 Rust 类型生成 TS）
┌───────────────────────▼───────────────────────────────────┐
│ ipc/ · #[tauri::command]，只做参数校验 + 调用 use case      │
├───────────────────────────────────────────────────────────┤
│ application/ · use case：CaptureImage / ConfirmInbox /      │
│   MergeNodes / AttachAssets / Search / Export。编排事务边界  │
├───────────────────────────────────────────────────────────┤
│ domain/ · 纯类型与纯函数，零 IO，可单测                      │
│   Node Edge Subgraph RelType MergeStrategy ConflictPolicy   │
│   Hlc Reduce（Command → Vec<Event> 的纯函数）                │
│   ExportPlan（(Subgraph, Options) → FilePlan[] 的纯函数）    │
├───────────────────────────────────────────────────────────┤
│ infra/ · 全部是实现，全部可替换                              │
│   db(GraphRepository/EventStore)  assets  ocr  search        │
│   gateway(ModelGateway)  jobs  export  secrets  sync(cursor) │
└───────────────────────────────────────────────────────────┘
```

**为什么这么切**：不是"为了微服务"，而是让每个跨边界调用都是一个**契约**。本地实现与未来云实现满足同一个 trait，替换点唯一。这是商业化演进的全部秘密，也是本项目的核心学习目标。

前端（`src/`）按"一屏一块"切，不做通用组件库：

| 文件 | 职责 | 行数量级 |
|---|---|---|
| `App.tsx` | 三栏骨架、宽度状态、轮询、快捷键、右键菜单、全局 write 动作 | ~550 |
| `tree.tsx` | `NavPane`（搜索/收藏/领域树/未归类）与 `TreePane`（一棵树）——**两处都实现 500ms 自动展开 + 三段热区** | ~760 |
| `panels.tsx` | `DetailPanel`（面包屑/星标/颜色/正文/原图/原始数据）、`ParentPicker`、`ExportDialog` | ~700 |
| `composer.tsx` | 常驻录入框：多图 chip、粘贴、⌘⏎、4 步 stepper | ~390 |
| `splitpane.tsx` | `useStoredWidth` + `Resizer`（指针捕获、rAF 节流、键盘、双击复位） | ~140 |
| `markdown.tsx` | 极简 Markdown → React 元素树（不用 `dangerouslySetInnerHTML`） | ~180 |
| `ui.tsx` | `useToasts` / `Modal` / `Menu` / `StatusBadge` / `ZoomImage` / 格式化 | ~160 |
| `api.ts` | 唯一 HTTP 出口 + 全部 TS 类型，`fileToBase64` | ~330 |

### 2.1 Rust 侧目录

```
src-tauri/
  Cargo.toml
  migrations/
    0001_init.sql
    0002_fts_cjk.sql            # FTS5 + 写入侧单字切分（见 §7）
    0003_vec.sql
  src/
    main.rs
    app.rs                    # Tauri builder、状态注入
    ipc/
      mod.rs                  # specta 导出 bindings
      node_cmd.rs edge_cmd.rs inbox_cmd.rs asset_cmd.rs
      search_cmd.rs export_cmd.rs
    domain/
      mod.rs hlc.rs node.rs edge.rs rel.rs subgraph.rs asset.rs
      command.rs reduce.rs    # 纯函数：Command -> Vec<Event>
      policy.rs               # 冲突策略、合并策略
      tree.rs                 # 树：list_trees / tree_of / ancestors_of（内存邻接表 + DFS）
      export_plan.rs          # 纯函数：(Subgraph, ExportOptions) -> FilePlan[]
    application/
      capture.rs confirm_inbox.rs merge_nodes.rs attach_assets.rs
      search.rs export.rs
    infra/
      db/
        pool.rs               # 连接池 + PRAGMA + 扩展注册
        migrate.rs
        event_store.rs        # append / read / cursor
        graph_repo.rs         # materialized 表读写
        projection.rs         # Event -> 表更新（含 asset_captions 重算）
        replay.rs             # 投影重建（校验与灾难恢复）
      assets.rs               # blake3 内容寻址 + resolve + GC
      ocr.rs                  # Windows.Media.Ocr / RapidOCR
      search/
        fts.rs vec.rs rrf.rs
      gateway/
        mod.rs router.rs openai_compat.rs usage.rs redact.rs
      jobs/
        queue.rs worker.rs
      export/
        writer.rs             # FilePlan -> 磁盘（唯一接触 FS 的地方）
      secrets.rs              # OS Keychain
      sync/
        cursor.rs             # v1 只定义协议结构，不发请求
```

---

## 3. 唯一真相源：op log

### 3.1 为什么不是"直接写表"

直接写表能跑，但会在三个地方付出代价：无法审计（"这个节点什么时候变成这样的"）、无法撤销（用户误点合并）、无法同步（没有变更流就没有增量）。而**先写事件再投影**的额外成本只有一个事务内的十几行代码，v1 完全不写同步逻辑，却把上面三条全部买下来了。

### 3.2 事件模型

```rust
pub struct Event {
    pub seq: i64,          // 本地插入序，单调；仅本机有意义
    pub id: String,        // ULID，跨设备幂等去重键
    pub hlc: String,       // 混合逻辑时钟，可字典序比较
    pub device_id: String, // 产生该事件的设备
    pub actor: Actor,      // User | Ai | System
    pub kind: EventKind,
    pub target_id: Option<String>,
    pub payload: serde_json::Value,
    pub created_at: i64,
}
```

v1 的事件类型（刻意少，只覆盖已验证需求）：

| EventKind | payload 关键字段 |
|---|---|
| `node.created` | 全字段快照（`parentId?` 时同事务补一条 `edge.created(part_of)`） |
| `node.updated` | `{fields: {title?, body_md?, raw_text?, level?, status?, kind?}}` —— `raw_text` 只接受**追加**（必须 `startsWith` 当前值），否则整条丢弃 |
| `node.summarized` | `{summary_md, model}` —— 只改 `body_md` 与 `summary_at`，不碰 `raw_text`、不碰资产（ADR-0009） |
| `node.recolored` | `{color}` —— 受控调色板 key 或 `null`；**不改 `updated_at`、不重建 FTS**（换个颜色不该把笔记顶到"最近修改"第一位） |
| `node.starred` | `{starred}` —— 写/清 `starred_at`；同上不改 `updated_at`。收藏是**事实**（"我收着了"），所以进 op log 而不是伴随表（ADR-0010） |
| `node.moved` | `{id, parent_id \| null}` —— reduce 展开成 `edge.deleted(reason:"remounted")` + `edge.created/restored(part_of)` |
| `node.merged` | `{keep_id, merged_ids[], strategy}` |
| `node.deleted` | `{}`（软删，写 `deleted_at`） |
| `edge.created` | 全字段 |
| `edge.updated` | `{fields: {rel?, weight?, status?}}` |
| `edge.restored` | `{}` —— 复活一条软删边（**挂回原父节点时必须走这条，不能重新 INSERT**，见 §8.3） |
| `edge.deleted` | `{reason?}`（`"detach"` 摘下 / `"remounted"` 改挂 / `"rejected"` 拒绝） |
| `tag.added` / `tag.removed` | `{tag}` |
| `asset.registered` | `{hash, mime, bytes, width?, height?}` —— 内容寻址登记（不在 `node_assets` 上，但同样是事件） |
| `asset.attached` | `{asset_id, role, ord, caption?}` |
| `asset.detached` | `{asset_id, role}` |
| `asset.reordered` | `{order: [asset_id...]}`（数组即新顺序，免去每图一条事件） |
| `asset.annotated` | `{asset_id, role, fields: {caption?}}` |
| `inbox.accepted` / `inbox.rejected` | `{node_id, edits?}`（投影侧展开成 `node.updated` + `edge.updated`） |

> **不在这里的事件**：归类建议（`node_advice`）是普通表，不是事件。判据见 §4 末尾与 ADR-0009。
>
> **`node.moved` 是逻辑命令，不是最终事件**。`reduce()` 把它展开成"删旧父边 + 建/复活新父边"两条真实的 `edge.*` 事件——这样投影侧不需要知道"移动"这个概念，只需要知道边怎么增删。这是 ADR-0003"投影是通用函数"的直接后果。`node.summarized` 同理是给"总结这件事"起一个名字，投影侧只做一次 UPDATE。

### 3.3 HLC（混合逻辑时钟）

格式：`{16 位十六进制物理毫秒}:{4 位十六进制计数器}:{device_id}`
例：`0000018F3A2B1C40:0003:dev-a1b2`

- 物理部分补零到固定宽度，保证**字符串比较 == 时间比较**（这是能直接放进 SQLite 索引、写进 `ORDER BY` 的前提）。
- 本地事件：`max(now_ms, last.physical)`，相同则 counter+1。
- 收到远端事件：`physical = max(now, last, remote)`，若等于 last 则 counter = max(counter, remote)+1，否则 counter 从 0 开始。
- 用途：**只在冲突裁决时使用**（LWW）。不做因果依赖检测——那是向量时钟的事，v1 不需要。

> 关键取舍：HLC 不是用来排序展示的。UI 排序用 `created_at`，冲突裁决用 `hlc`。混用会得到"时间倒流"的诡异结果。

### 3.4 写路径（唯一入口）

```rust
pub async fn apply(&self, cmd: Command) -> Result<Vec<Event>> {
    let mut tx = self.pool.begin().await?;

    // 1) 纯函数：读完必要的当前状态 -> 生成事件（可脱离数据库单测）
    let events = reduce(cmd, &self.clock, &read_view(&mut tx, &cmd).await?)?;

    // 2) 追加事件
    for ev in &events { insert_event(&mut tx, ev).await?; }

    // 3) 同事务内投影到 materialized 表
    for ev in &events { project(&mut tx, ev).await?; }

    tx.commit().await?;
    Ok(events)
}
```

**铁律**：事件与投影**同事务**。任何直接改表的代码路径都是 bug，CI 用 grep 兜底：`infra/db` 之外的模块禁止出现 `INSERT INTO nodes` / `UPDATE nodes`。

### 3.5 投影可重建（不变量测试）

`replay::rebuild()` 把全量事件重放进空库，逐表比对：

```
replay(events) == current materialized snapshot
```

在 CI 上对 fixture 库跑。这条测试是整个架构最便宜的保险：它同时证明了 reduce/project 无副作用泄漏、事件载荷完整、迁移没丢列。

> 别把它做成运行时机制。事件溯源当运行时用（每次读都重放）性能会崩；这里的定位是**校验 + 灾难恢复 + 未来做投影升级**。

### 3.6 迁移纪律

- 工具：`sqlx::migrate!`，**forward-only**，永不修改已应用的迁移文件。
- 破坏性变更走 expand–contract：① 加新列并双写 → ② 回填 → ③ 切读 → ④ 删旧列。每一步一个迁移。
- 迁移必须能在两种输入上正跑：**空库**、**上一版的真实库快照**。CI 两个都测。
- 每个迁移文件顶部注释写：改了什么、为什么、回滚是否可能。
- `PRAGMA user_version` 与 `schema_migrations` 双记，方便外部工具识别。

---

## 4. 数据模型

```sql
-- 连接层 PRAGMA（每次建连都设，pool.rs 里统一）
-- journal_mode=WAL; synchronous=NORMAL; foreign_keys=ON; busy_timeout=5000;

CREATE TABLE nodes (
  id             TEXT PRIMARY KEY,                 -- ULID：26 位 Crockford base32，字典序即时间序
  kind           TEXT NOT NULL DEFAULT 'note',     -- note|source|concept|question
  level          INTEGER NOT NULL DEFAULT 0,       -- 0 原子 / 1 主题 / 2 领域
  title          TEXT NOT NULL DEFAULT '',
  raw_text       TEXT NOT NULL DEFAULT '',         -- 原始数据：OCR 出的字 / 用户粘贴的原文。只增不改
  body_md        TEXT NOT NULL DEFAULT '',         -- 给人读的那一份：有总结时是总结，否则是原文
  summary_at     INTEGER,                          -- 非空 = body_md 是 AI 总结（ADR-0009）
  color          TEXT,                             -- 受控调色板 key：slate|blue|teal|green|amber|orange|rose|purple（ADR-0010）
  starred_at     INTEGER,                          -- 收藏时间（NULL = 未收藏）；进 op log，因为收藏是事实
  body_crdt      BLOB,                             -- v1 恒为 NULL，为协作预留
  asset_captions TEXT NOT NULL DEFAULT '',         -- 投影列：该节点全部图注拼接，供 FTS
  status         TEXT NOT NULL DEFAULT 'inbox',    -- inbox|active|archived
  origin         TEXT NOT NULL DEFAULT 'human',    -- human|ai|import
  confidence     REAL,                             -- 只在库里，不上界面
  hlc            TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER
);
-- raw_text 的写死在 reduce() 里：必须 rt.startsWith(curRaw) 才接受（追加语义），
-- 否则整条写入丢弃。任何人都不能换掉用户提供的原件，AI 也不行。

CREATE TABLE edges (
  id          TEXT PRIMARY KEY,
  src_id      TEXT NOT NULL REFERENCES nodes(id),
  dst_id      TEXT NOT NULL REFERENCES nodes(id),
  rel         TEXT NOT NULL,                     -- 受控词表，见 rel.rs；part_of 是树骨架
  directed    INTEGER NOT NULL DEFAULT 1,
  weight      REAL NOT NULL DEFAULT 1.0,
  status      TEXT NOT NULL DEFAULT 'candidate', -- candidate|active|rejected
  origin      TEXT NOT NULL DEFAULT 'ai',
  confidence  REAL,
  hlc         TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  UNIQUE (src_id, dst_id, rel)
);
-- ⚠️ UNIQUE 不区分 deleted_at：软删的行仍然占位。
-- 所以"挂回原父节点"必须复用旧行（edge.restored / edge.updated 提 status），不能 INSERT 新行。
CREATE INDEX idx_edges_partof ON edges(dst_id, src_id) WHERE rel = 'part_of' AND deleted_at IS NULL;

CREATE TABLE node_tags (
  node_id    TEXT NOT NULL REFERENCES nodes(id),
  tag        TEXT NOT NULL,
  hlc        TEXT NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (node_id, tag)
);

CREATE TABLE node_redirects (           -- 合并后保留的跳转，永不物理删点
  from_id TEXT PRIMARY KEY,
  to_id   TEXT NOT NULL,
  hlc     TEXT NOT NULL
);

CREATE TABLE assets (
  id         TEXT PRIMARY KEY,
  blake3     TEXT NOT NULL UNIQUE,      -- 内容寻址：同一张图只存一份
  mime       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  width      INTEGER, height INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE node_assets (              -- 一个节点可挂多张图：手写原图本身就是内容载体
  node_id   TEXT NOT NULL REFERENCES nodes(id),
  asset_id  TEXT NOT NULL REFERENCES assets(id),
  role      TEXT NOT NULL,              -- primary|supporting|thumb|ocr_pre
  ord       INTEGER NOT NULL DEFAULT 0, -- 展示顺序，Markdown 导出按此排列
  caption   TEXT,                       -- 用户可编辑图注；为空则导出不渲染 caption
  hlc       TEXT NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (node_id, asset_id, role)
);

CREATE TABLE asset_derivations (        -- 文字是某次 OCR 的产物，必须记住是哪一次
  asset_id   TEXT NOT NULL REFERENCES assets(id),
  kind       TEXT NOT NULL,             -- ocr_text|thumb|crop
  engine     TEXT NOT NULL,             -- windows.ocr|rapidocr|gpt-4o
  engine_ver TEXT NOT NULL DEFAULT '',
  text       TEXT,
  confidence REAL,
  job_id     TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (asset_id, kind, engine, engine_ver)
);

CREATE TABLE events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  hlc        TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  actor      TEXT NOT NULL,
  kind       TEXT NOT NULL,
  target_id  TEXT,
  payload    TEXT NOT NULL,             -- JSON
  created_at INTEGER NOT NULL
);

CREATE TABLE jobs (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  dedupe_key TEXT,                      -- 幂等键，见 §6
  payload    TEXT NOT NULL,
  status     TEXT NOT NULL,             -- queued|running|done|failed|dead
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_after  INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE usage_events (             -- 商业化计量点，v1 只记录不限额
  id           TEXT PRIMARY KEY,
  ts           INTEGER NOT NULL,
  provider     TEXT NOT NULL,
  model        TEXT NOT NULL,
  task         TEXT NOT NULL,           -- ocr|extract|relate|embed|summarize
  in_tokens    INTEGER, out_tokens INTEGER,
  cost_micros  INTEGER,
  request_hash TEXT
);

CREATE TABLE node_advice (              -- 归类建议：可丢弃的推测，不进 op log（ADR-0009）
  node_id    TEXT PRIMARY KEY REFERENCES nodes(id),
  parent_id  TEXT,                      -- 建议挂到哪个节点下；NULL = 建议先不归类
  root_id    TEXT,                      -- 冗余存一份所属树的根，省一次向上走
  reason     TEXT NOT NULL DEFAULT '',  -- 给用户看的一句话理由（"和「上下文管理」重合度最高"）
  confidence REAL NOT NULL DEFAULT 0,   -- 只在库里，不上界面
  via        TEXT NOT NULL DEFAULT 'local', -- local|openai-compatible
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_edges_src   ON edges(src_id, rel) WHERE deleted_at IS NULL;
CREATE INDEX idx_edges_dst   ON edges(dst_id, rel) WHERE deleted_at IS NULL;
CREATE INDEX idx_nodes_st    ON nodes(status, updated_at);
CREATE INDEX idx_nodes_summary ON nodes(summary_at) WHERE summary_at IS NOT NULL;
CREATE INDEX idx_nodes_starred ON nodes(starred_at) WHERE starred_at IS NOT NULL;
CREATE INDEX idx_events_hlc  ON events(hlc);
CREATE INDEX idx_events_tgt  ON events(target_id, seq);
CREATE INDEX idx_jobs_ready  ON jobs(status, run_after);
CREATE INDEX idx_node_assets ON node_assets(node_id, ord) WHERE deleted_at IS NULL;

-- 主图至多一张
CREATE UNIQUE INDEX idx_node_primary ON node_assets(node_id)
  WHERE role = 'primary' AND deleted_at IS NULL;
```

**`node_advice` 为什么不是投影**：op log 里只放"发生过的事实"，不放"系统当时的看法"。
"我把这条挂到了「上下文管理」下面"是事实；"我认为它应该挂在上下文管理下面"是意见。
意见会被重放、会产生冲突、会在换模型时集体失效——它不该有这些性质。
`replayCheck()` 不比对这张表，`rebuildProjection()` 只是把它清掉（FK 子表），丢了重算即可。

### 4.1 树遍历（应用层邻接表 + DFS，不进 SQL）

树 = `edges(rel='part_of' AND status='active' AND deleted_at IS NULL)` 的传递闭包，`src` 是子、`dst` 是父。

**不做的事情**：用递归 CTE 逐个节点向下展开。带完整路径的环检测在深树上是指数级（beads 的实测：500 节点/2500 边，SQL 版 >120s，改成应用层 DFS + 邻接表后 1.6ms）。单机几千节点的量级下，一次把全部 `part_of` 边读进内存再 DFS，比让 SQLite 反复物化中间结果快一到两个数量级。

```sql
-- 一次查询取出全部骨架边（不是每节点一次）
SELECT id, src_id, dst_id FROM edges
WHERE rel = 'part_of' AND status = 'active' AND deleted_at IS NULL;
```

```rust
// domain/tree.rs —— 纯函数，输入是上一条 SQL 的行
pub fn tree_of(root: &str, edges: &[(String, String)]) -> Vec<TreeRow> {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for (src, dst) in edges { children.entry(dst).or_default().push(src); }
    let mut out = Vec::new();
    let mut seen = HashSet::new();          // 防环：数据层已拦，但读路径不能假设它一定干净
    dfs(root, 0, &children, &mut seen, &mut out);
    out                                      // DFS 序：子孙紧随祖先，折叠只需跳过后续更深的行
}
```

三个细节：

- **DFS 序而非嵌套结构**：服务端返回扁平数组（每项带 `depth`/`parentId`/`childCount`），前端折叠只需"遇到折叠节点时跳过它后面所有 `depth` 更大的行"。嵌套 JSON 会让前端重复做一遍递归，且不利于虚拟滚动。
- **`seen` 集合仍要留**：`node.move` 已经在写入时拦了 `would_cycle`，但读路径是面对历史数据的——旧事件可能包含环（比如两个人同时移动）。读不崩比读得对更重要。
- **`listTrees` 的"根"定义**：没有 active `part_of` 父边的节点。有孩子 → 领域树；没孩子 → 未归类。**这个定义依赖数据一致性**，所以 `node.move` 必须保证"移动后旧父边确实被删"，否则会出现节点同时属于两棵树。

关系视图（ego network）的递归 CTE 仍然保留在 `search.rs` 里，用于"查看相关"这类可选功能，depth 硬顶 3。它不再是主视图的路径。

---

## 5. 冲突与合并语义

提前定好，v1 的代码按它写，v2 才有资格谈同步。

| 数据 | 策略 | 实现要点 |
|---|---|---|
| 标量字段（title / status / level / rel） | **LWW**，比 `(hlc, device_id)` | `device_id` 参与比较是为了打破完全平局，保证收敛 |
| 标签集合 | **set-union + tombstone（删优先）** | 只并集会"删不掉"，必须有 `node_tags.deleted_at` |
| 边集合 | **delete-wins** | 同上；且 `UNIQUE(src,dst,rel)` 天然去重 |
| **节点归属（`part_of`）** | **单父 + 最后写入胜（在 UI 层）** | 数据层允许多条 `part_of`（为多归属留口），但 `treeOf` 取第一条 active 父边。同步时若两端各自移动同一节点 → `hlc` 大的父边生效，另一条被软删。**这是 LWW 用在边上，不是用在节点上** |
| 节点↔资产关联 | set-union + tombstone | `node_assets.deleted_at`；解除关联 ≠ 删资产 |
| 正文富文本 | CRDT（v2 接 Yjs，v1 单机全量写） | `body_crdt` 列留位 |
| 合并 | **redirect，永不物理删** | `node_redirects` 做传递解析；合并产生 `node.merged` 事件，可撤销 |
| 资产 | 内容寻址，天然幂等 | 同一 blake3 只落一次盘 |

**无向边的坑**：写入时按字典序归一化 `(min,max)` 存 `src,dst`，`directed=0`。否则 `A→B` 与 `B→A` 会各存一条。

**合并必须是一等操作**，不是"改个 parent_id"。`mergeNodes(keepId, mergeIds[], strategy)` 要做六件事：**迁移 `part_of` 父边**（若被合并节点有父、保留节点没有，则把父边改挂过去）、重连其他所有边（含去重与自环清理）、迁移 tags/assets、重算 `asset_captions`、写 redirect、把被合并节点标 `archived` 而非删除。这是 Inbox 审阅的自然延伸——用户看到"这看起来是同一个东西"时，得有按钮可按。

**环的第二个入口是合并**：`A > B > C`，把 `C` 合并进 `A` 会让 `A` 成为自己的孙子。`reconcileEdges` 重连时必须跳过会产生环的边（用 `descendantsOf` 判），否则 `treeOf` 的 `seen` 集合会静默吞掉节点——用户看到的是"我的笔记不见了"。

---

## 6. 摄取管线

```
capture → normalize → ocr → suggest → summarize(可选) → inbox → confirm → tree
```

每个阶段是一个 `jobs` 行，`dedupe_key` 保证幂等，重跑不产生第二份数据。

| 阶段 | 实现 | 备注 |
|---|---|---|
| capture | Tauri 拖拽/粘贴（**支持多文件**）→ 写临时文件 | 先落盘再处理，避免大图占内存 |
| normalize | `image` crate：EXIF 旋转、长边缩到 2048、转 JPEG q85 | 省 token 的第一刀 |
| **ocr** | **本地优先**：Windows.Media.Ocr（零依赖）或 RapidOCR(onnxruntime) | 结果写 `asset_derivations`，文本**追加**进 `nodes.raw_text` |
| **suggest** | `ModelGateway.run(task='relate')`，输入新内容 + 现有树的提纲，输出 `{parent_id, reason, confidence}` | 写 `node_advice`（普通表，不进 op log）；模型编造 id 一律退回"未归类" |
| **summarize** | `ModelGateway.run(task='summarize')`，输入 `raw_text` + 主图 | **只有用户勾选才入队**；产 `node.summarized` 事件，只改 `body_md` + `summary_at` |
| embed | `task='embed'`，落 `node_vec` | 记 `embedding_model`，换模型需全量重嵌 |
| relate | `task='relate'`，输入新节点 + 候选邻居摘要，输出**受控词表内**的边 | 只产 `candidate` 边，永不 `active`；**不再是主流程的一环** |
| inbox | 卡片呈现：缩略图 + 标题 + 原文前 220 字 + **建议放到哪 + 一句理由** + 「让 agent 写一份总结」复选框 | 用户只做一次决定：点头，或者换个位置 |
| confirm | `inbox.accept` + 可选 `node.move` + 可选入队 `summarize` | 归类失败不回滚整条（宁可进"未归类"，也不要卡住内容） |

**为什么 OCR 走本地**：识别与结构化是两个任务，成本差一个数量级。手写识别失败后重试一次 LLM 的钱，够跑几十次本地 OCR。而且本地 OCR 让"看图"这个动作在断网时也能部分工作。

**为什么建议和总结是两个独立任务**：建议要快（用户等的是"放哪儿"），总结可以慢（用户已经点头了，正在等一份能长期读的正文）。合成一个任务会让"我只想归档，不要总结"的路径白付一次 token。

**为什么必须留 `raw`**：`ModelGateway` 返回值里带 `raw: unknown`，落到 job payload。调 prompt 时这是唯一证据；也是未来做"AI 为什么这么理解"的依据。同时要有 `redact` 层，导出诊断包前去掉图片内容与正文。

**Golden set**：`fixtures/golden/` 放 30–50 张真实手写图 + 期望 JSON + 期望的归类位置。一个 `cargo test --features eval` 的脚本输出：字段级准确率、**归类命中率（建议的父节点是否就是用户最终选的）**、平均 token 成本。90% 的独立开发者跳过这一步，然后在第 20 次改 prompt 时彻底失去方向。

---

## 6.5 图片是内容，不是附件

这是本项目与"文本笔记 + 插图"类产品的根本差别，必须在数据模型里体现。

### 6.5.1 双表示模型

一个节点有**两种表示**，二者都是内容本体，不是主从关系：

| 表示 | 存放 | 特点 |
|---|---|---|
| 派生的文字（`raw_text` → `body_md`） | 节点字段（两列） | `raw_text` 是 OCR 的原样结果，只增不改；`body_md` 是给人读的那份（总结或原文副本）|
| 原始图（`node_assets` 1..N） | 内容寻址资产 | 保留笔迹、箭头、圈选、涂改、版式——这些信息在 OCR 文本里全部丢失 |

**这两列分开是 ADR-0009 的核心**。第一版把它们合成一列（`> 摘要` + `---` + `**OCR 原文**`），
结果是"总结一生成，用户拍的原话就被改写覆盖了"，而且重跑一次总结会把上一次的总结当原文再总结，
越跑越远。

因此产品上**不提供"仅文本"视图**：正文编辑区旁必须有图片栏，低 OCR 置信度时默认展开对照。UI 结构是 **文本 ↔ 原图 并排**，而不是"正文 + 一张缩略图"。

### 6.5.2 一个节点多张图

用户的原话是"有些内容是从图片里提取的文字，但文字表达不如原图清楚"。这直接推出：

- **主图 + 辅图**：`role='primary'`（该节点的主要视觉来源，通常 1 张）、`role='supporting'`（补充页、局部放大、相关手稿）。用部分唯一索引保证主图至多一张。
- **顺序有意义**：多页手写稿的阅读顺序即 `ord`，导出时按此排列。
- **图注**：`caption` 可编辑。它是文字与图之间的桥——OCR 读错的地方，用户可以在图注里写正确说法，而不用改坏 `body_md`。
- **正文内联图**：`body_md` 支持 `asset:` 伪 URL（`![](asset:<asset_id>)`），用于"图在段落中间"的表达（如流程图插在说明文字中间）。导出时统一重写为相对路径。否则只能把所有图堆在文末，可读性很差。

### 6.5.3 派生来源可追溯

文字是"某次 OCR 的产物"，就必须记住是哪一次。否则换引擎、改 prompt、重跑之后就再也无法回答"这段文字当初是怎么来的、为什么和原图对不上"。`asset_derivations` 表（见 §4）留档每一轮 OCR：引擎、版本、全文、置信度、job_id。

一次节点摄取可能产生多轮派生（本地 OCR → LLM 校正 → 重新识别），全部留档，UI 可展示"这段文字来自 2026-11-24 的 rapidocr，置信度 0.83"。**这是"文字不如原图清楚"这一事实的技术兜底**：不确定的地方能立刻回到原图。

### 6.5.4 连带影响（已并入各处）

- **检索**：`body_md` 已含 OCR 文本，天然可搜；`caption` 由投影拼进 `nodes.asset_captions` 列（FTS 第三列），`asset_derivations.text` 走独立检索通道并入 RRF——否则"我记得图上写了 XX"搜不到。详见 §7。
- **token 成本**：一张图进 LLM 前先缩到长边 2048（`normalize`），本地 OCR 拿文本后，**第二次调用只发文本 + 缩略图**，不再发全图。
- **删除语义**：解除 `node_assets` 关联 ≠ 删除资产（内容寻址，可能被其他节点引用）。资产 GC 必须是独立的低频任务：`blake3` 无任何引用且无 `asset_derivations` 依赖时才可物理删。
- **导出**：见 §9.2，图必须落盘为相对路径文件，绝不 base64 内嵌。

---

## 7. 检索

三层混合，用 **RRF（Reciprocal Rank Fusion, k=60）** 融合，不做分数归一化（各层分数量纲不可比，归一化是伪科学）：

```
检索 = FTS5(BM25) ⊕ sqlite-vec(cosine) ⊕ 图距离(ego 内一跳加权)
```

**中文分词是硬约束**：这一条我们在 demo 里实测过三种方案，结论写在下面，不要再凭直觉选。

| 方案 | 1 字查询 | 2 字查询 | 3 字查询 | 英文 | 结论 |
|---|---|---|---|---|---|
| `unicode61`（默认） | ✗ | ✗ | ✗ | ✓ | 连续 CJK 被当成**一个 token**，中文基本不可用 |
| `trigram` | ✗ | ✗ | ✓ | ✓ | <3 字符零召回；中文最常见的两字词正好掉进坑里 |
| **`unicode61` + 写入侧单字切分** | ✓ | ✓ | ✓ | ✓ | **采用**。代价是索引体积约 3× |

具体做法：写入侧 `segmentForIndex(text)` 在**每个 CJK 字符两侧插空格**（英文单词保持完整），使每个汉字成为一个独立 token；查询侧 `queryTokens(text)` 用同样规则切分，并把相邻 token 包成 FTS5 短语（`"中 文"`）以保证顺序。实测 1 字"中"、2 字"中文"、3 字"中文测"、英文 `Agent`/`prompt` 全部命中，且 BM25 分数随命中字符数递增。

```sql
CREATE VIRTUAL TABLE node_fts USING fts5(
  node_id UNINDEXED, title, body_md, captions,
  tokenize='unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE node_vec USING vec0(node_id TEXT PRIMARY KEY, embedding FLOAT[1024]);
```

> **`raw_text` 也要进 FTS**。没有总结的节点，`body_md` 是原文副本；但一旦总结生成，`body_md`
> 就换成了总结——如果只索引 `body_md`，用户拍的原话就搜不到了。所以 `reindexNode()` 在两段都写：
> 先写 `body_md`，再 `UPDATE node_fts SET body = body || ' ' || ? WHERE node_id = ?` 追加 `raw_text`
> （仅当 `raw_text !== body_md`）。这是"原始数据永不丢"对用户的实际意义——不是"存在库里"，
> 而是"你还能搜到它"。

> 为什么不用 `content='nodes'` 的外部内容表：`title`/`body_md` 的**索引形态**（单字切分后）与存储形态不同，外部内容表会让 FTS 直接读原始列，切分就失效了。所以这里存一份切分后的副本，写入时由 `reindexNode()` 维护。

> **`asset_captions` 是投影列**：`node_assets.caption` 变更时由 `projection.rs` 按 `ord` 重新拼接该节点全部图注，写入 `nodes.asset_captions`，再由触发器维护 FTS。这样"我记得图上写着 XX"能搜到，而无需在检索时 JOIN 多表。
> `asset_derivations.text` 的检索走**独立查询通道**并入 RRF（不塞进 `node_fts`，因为一段 OCR 文本可能对应多个节点，进主列会污染 BM25 统计）。

> `sqlite-vec` 是暴力检索（无近似索引），10 万级向量仍在毫秒量级，够用到商业化早期。扩容时换掉的只是 `search/vec.rs` 一个文件。
> 扩展加载注意：扩展必须在**建连接池之前**全局注册（`sqlite3_auto_extension`，一个 `unsafe` 块，进程内一次）。若这条路走起来别扭，退路是用 `rusqlite` + `spawn_blocking`，不影响上层契约。

---

## 8. 树的可用性

v1 曾把这一节写成"图的可用性"，讨论力导向图超过 500 点就是毛球、要怎么用 ego network 与社区着色缓解。**那是为一个用户并不需要的功能做优化**。改成树之后，这一节要回答的问题完全不同。

### 8.1 三档视图（沿用调研结论，只是落到树上）

| 规模 | 视图 | 备注 |
|---|---|---|
| 单树 < 50 节点 | 全展开目录 | 直接看到全部条目，最接近纸笔体验 |
| 50–500 | 折叠树（默认 2 层） | 只展开当前路径，其余收成一行计数 |
| > 500 | 树 + 搜索/筛选 | 超过这个量级，"看全貌"已经不是需求，定位才是 |

真正的上限不是渲染性能，而是**可读性**。一个屏幕能放下的行数是 30–40 行，超过就要靠折叠与搜索。

### 8.2 每行要带的信息

树行是主界面的最小单元，信息密度决定可用性。**行高固定 26px**——这个数字不是随便取的：行高由字体撑开时，不同深度的行会因为字重/图标基线差 1–2px，滚动时整棵树在抖。

- **层缩进分段走**：`paddingLeft = 8 + min(depth, 4) * 16 + max(0, depth - 4) * 6`。前四层每层 16px（层级清晰），第五层起每层只给 6px（承认"再深就不该靠缩进数"）。depth=8 的总缩进是 96px，旧方案 `depth*18` 是 144px。VS Code 的 `workbench.tree.indent` 默认只有 8px，可作为下界参考。
- **层级靠明暗区分，不靠字重**：depth 1–2 用 `--fg`、3–4 用 `--fg-dim`、≥5 用 `--fg-faint`。改字重会让不同深度的行看起来不一样高。
- **引导线只在 hover 时出现**：用 `repeating-linear-gradient` 画在行背景上，默认 `opacity: 0`，hover 提到可见。常驻引导线在 26px 行高下把整屏切成网格，反而更乱（VS Code 的 `renderIndentGuides` 默认也是 onHover）。
- **节点类型图标**（note `○` / concept `◇` / source `▤` / question `?`），一眼分辨"自己的想法"与"抄来的资料"
- **子节点计数**（`treerow-count`），折叠时替代展开——否则用户不知道里面有没有东西
- **颜色圆点**（6px）与树根行左侧 3px 色带：颜色是"门类"的标识，不是每一行的装饰
- **Ingest 状态**：`inbox` 状态的节点用暖色描边标出，因为它还没被正式接纳
- **有原图标记**：有 `primary` 资产的节点加角标。这是本产品的差异点，不能在树里丢掉

### 8.3 拖拽挂载

- 拖动源是整个树行（`draggable="true"`），拖拽状态存在模块级 `dragState`（不触发 React 重渲染，否则拖动 60 次就重渲染 60 次）
- **三段热区**：上 25% = 放到前面、中间 50% = 放进去、下 25% = 放到后面；另外"指针离行垂直中心 < 6px"一律判为"放进去"——"放进去"才是常用意图，剩下两条窄缝留给精确插入。
  - ⚠️ **v1 的已知谎**：`nodes` 没有 `order` 列，所以 before/after 目前退化成"挂进去"。插入线只画视觉，语义是一样的。要真做同级排序需要 `order_key`（fractional index）进 op log，那是另一个 ADR 的量级。
- **投放目标三类**：树行 / 折叠节点的树行（500ms 自动展开，见下）/ 树的空白区（摘成新的领域树，`.treelist.droproot::after` 显示"移到根级"提示条）
- **500ms 自动展开**：条件收得很窄——**有子节点 且 当前是折叠的**。悬停 500ms 开始展开；`dragleave` 之后 **100ms 才取消**（防抖，否则指针抖一下就前功尽弃）；移到另一行立刻 `clearTimeout` 重新计时。**展开之后不收回**：Finder 的"拖离即收回"用在知识树上会让人"刚展开的层级又没了"。
- **侧栏同款**：拖到左侧"知识领域"里的某一棵树上，它就地展开子节点，可以直接拖到第二层、第三层，而不是"拖到树根 → 进入这棵树 → 再拖一次"（用户 m02028 第 5 条的原话）。
- **拖动中高亮**：目标行加 `.drop-before` / `.drop-into` / `.drop-after` 类（2px `--accent` 插入线，左端对齐到 `--indent`），源行 `.dragging-src` 降到 0.45 透明度并 `cursor:grabbing`；`body.dragging` 禁掉所有 hover 过渡，否则拖动时整屏在闪。
- **禁止目标**：自己的子孙节点（服务端 `would_cycle` 兜底，前端也可提前判断，避免一次失败的往返）
- **错误必须有话说**：`would_cycle` 返回的不是 500 而是 422 + 中文文案，UI 直接 toast，不能吞掉

**自动滚动**：拖到列表上下边 24px 内开始滚动，速度 `clamp(4, distance * 0.25, 16)` px/帧。没有它，"拖到一棵 300 节点的树的底部"是做不到的。

### 8.4 折叠状态不持久化（v1 的诚实取舍）

折叠是纯 UI 状态，不进 `events`。理由是它变化太频繁（每次点击一次事件会污染 op log），且它不是"知识"而是"视角"。代价是刷新后回到默认展开层级——如果用户抱怨，再存进 `localStorage`（那是另一个存储，不会污染事件流）。

**但栏宽要持久化**：宽度变化频率低、是设备本地的偏好、不进 op log。只写 `localStorage["tangram.layout.nav" | "tangram.layout.detail"]`，而且**只在 `pointerup` 时写**——拖动过程中每帧写一次既费 IO 又会让"拖到一半刷新"留下一个用户没打算保存的值。

### 8.5 为什么不做"树 + 图"双视图

用户明确说"我不需要知道图之间的关系"。在同一版 UI 里同时提供两种主视图，等于把选择成本转嫁给用户，而且会让两套渲染代码都得不到打磨。**关系视图留到用户主动要求时再做**（见 ADR-0008 的"重新审视"条件）。

### 8.6 详情页只放三样东西（v3，ADR-0009）

打开一个节点，屏幕上只有：

| 区域 | 内容 | 为什么是它 |
|---|---|---|
| 标题 | 可内联编辑的输入框，去掉边框，hover 才显形 | 标题是用户的，不是系统的；但也不需要单独一个"编辑"按钮 |
| 正文 | **总结**（Markdown 渲染），没有总结时显示原文；标头写明这是"总结"还是"内容" | 这是用户回来读的东西 |
| 原始 | 原始图片（可设主图/移除）+ 折叠的"原始数据" | 这是用户确认"系统没改我东西"的地方 |

**不在这里的**：关系列表、置信度、来源、层级、创建/更新时间、候选边确认按钮。它们曾经都在，
用户的原话是"这些内容我如果作为用户的话为什么要知道"。

判据可以写死：**任何出现在界面上的字段，用户都必须能对它做出一个动作**。
置信度——用户能做什么？相信或不信？那不是动作，那是赌博。所以它不该出现。

### 8.7 没有「待确认」页：未归类就是侧栏底部的一格（v4，ADR-0010）

v3 曾把这一节写成"待确认页回答两个问题"，一整个 Tab、一列卡片、J/K 键上下走。v4 把它删了。

**待确认不是一种"页面"，是一种"状态"。** 把它做成 Tab，等于要求用户定期"去一个房间做分类"；把它放回树旁边，分类就发生在"我看到它的时候"。而且这两个状态本来就在同一棵树上（未归类节点只是暂时没有 active `part_of` 父边），分成两个 Tab 是**用界面的裂缝去掩盖数据模型的连续**。

现在的形态：

- 左侧栏分区顺序固定：**收藏 → 知识领域（flex:1）→ 未归类（底部，可折叠，带计数徽章）**
- 未归类同时容纳两种东西：刚进来还没有归属的节点（`/api/loose`：既无 active `part_of` 父边、也无子节点），以及正在 OCR 的节点（行上一个脉冲点，无 spinner）
- 打开一个未归类节点，右侧详情里就是「建议归入 X + 就放这里 / 换一个」，一次点头
- 卡片式的四行布局（缩略图 / 标题 / 原文前 220 字 / 放到哪）保留在 `DetailPanel` 的 `suggestbar` 里，因为它回答的还是那两个问题，只是不再独占一个页面

### 8.8 三栏 + 每栏都能拖（v4，ADR-0010）

```
┌──────────┬──────────────────────────────┬──────────────┐
│ 导航     │ 主区：composer + 树            │ 详情          │
│ 搜索     │                              │ （选中才出现） │
│ 收藏     │                              │              │
│ 知识树   │                              │              │
│ 未归类   │                              │              │
└──────────┴──────────────────────────────┴──────────────┘
```

| 项 | 数值 | 理由 |
|---|---|---|
| 导航栏 | `200–420`，默认 **260** | Obsidian 300 / Notion 旧版 230 / Logseq 240–460，都在这个带里 |
| 详情栏 | `320–640`，默认 **380** | 只读正文 + 原图，不需要更宽；超出就该全屏 |
| 主区 | `min-width: 420` | 低于这个宽度，树行标题开始被截成省略号 |
| 分隔条 | 视觉 **1px**，命中区 **9px**（`::before { inset: 0 -4px }`） | 1px 的线鼠标根本点不中；9px 既好点又不挡内容 |
| hover 高亮 | 变 2px `--accent`，`transition-delay: 300ms` | **鼠标横穿时不闪**，停住了才亮；拖动中立即变色 |
| 双击 | 复位到默认宽度 | 用户拖坏了要有一条回来的路 |
| 键盘 | `←/→` 8px、`Shift+←/→` 32px、`Home/End` 极值、`Enter` 折叠 | `role="separator"` + `aria-valuenow/min/max` + `tabIndex=0` |

实现要点：`pointerdown` + `setPointerCapture` + `requestAnimationFrame` 节流；拖动中给 `body` 加 `.resizing`（全局 `user-select:none; cursor:col-resize`，并让 `iframe/canvas` 不吃指针——否则指针移到它们上面事件就断了）。

为什么不用 CSS `resize: horizontal`：不能双击复位、不能键盘操作、不能约束上下限，而且分隔条高度会被内容撑成"只能拖一段"。

### 8.9 录入是常驻对话框，不是"添加"按钮（v4，ADR-0010）

用户的原话是"像对话框一样，而不是现在这种添加样式的"。所以 `CaptureDialog` 那个模态框删了，换成主区顶部常驻的 `Composer`。

| 维度 | 规格 |
|---|---|
| 形态 | `max-width: 720px`，圆角 12px，`:focus-within` 描边变蓝 + 3px 外光圈 |
| 图文同放 | 图片是文字**上方**的 56×56 缩略图条；提交时**合并成同一条知识** |
| 提交 | `⌘/Ctrl+Enter`；`Enter` 换行；`Esc` 清空 |
| 输入框 | `min-height:44px; max-height:180px`，高度按 `scrollHeight` 自适应 |
| 粘贴 | 剪贴板图片直接变 chip，不等上传 |
| 上限 | **9 张 / 单张 10MB**（Claude 是 20 张 / 10MB，我们留一半余量） |
| 处理中 | **4 步 stepper**（已入库 → 正在判断放到哪棵树 → 可选：生成总结 → 完成），不用 spinner |
| 空状态 | "丢点东西进来：截图、一段笔记、一个链接…" + 三条提示，`localStorage["tangram.composer.used"]` 记住后收起 |
| 拖文件 | **不直接提交**，交给 composer 变成一个 chip——用户还能补一句"这是我的想法" |

**为什么不用 spinner**：用户要知道"卡在哪一步"，而不是"系统很忙"。4 步里第 1 步（已入库）**永远不会回滚**——原始数据一旦落盘就安全了，后面的总结失败只是"没有总结"，不是"东西丢了"。

**服务端怎么接**：`POST /api/capture` 按 `group` 分组，同组条目合并成一条知识（`ingestGroup`：以第一张图建节点，其余图挂成 `supporting`，所有文字用 `\n\n` 拼进 `raw_text`）。`item.parentId` 会被 `ingestOne` 解析并直接落成 `part_of` 边——**用户指定的位置优先于 agent 建议**。

**未来会变**：接入真模型后如果整条链路超过 10 秒，4 步 stepper 就不够用了，要改成"提交后立刻返回、后台完成后在未归类区亮起来"，也就是把 composer 从"请求-响应"改成"投递-通知"。


---

## 9. 商业化预留与数据出口

### 9.1 预留接口（v1 只留位，不实现）

| 预留点 | v1 | 未来 |
|---|---|---|
| `ModelGateway` 按 **task** 路由 | 配置里 task→provider/model | 免费用户走便宜模型、Pro 走强模型、自建推理 |
| `usage_events` 记账 | 每次调用写一行 | 额度、账单、成本分析 |
| `Entitlements` trait | 恒返回 `true` | 订阅校验、灰度开关 |
| `IAssetStore` | 本地 `assets/<ab>/<cd>/<hash>` | S3/R2，**key 不变**（内容寻址的红利） |
| `GraphRepository` | SQLite | Postgres + 同样的方法签名 |
| `events` 表 | 无同步 | 增量同步的唯一天然来源 |
| `ExportPlan` | 本地写盘 | 服务端生成分享包（同一纯函数） |

**密钥**：BYOK，存 OS Keychain（`keyring` crate），DB 里只存 `key_ref` 标识。永不写日志、永不进导出包。

### 9.2 数据出口（导出）

#### 章节级 Markdown（v1 必做）

"导出某个章节的笔记"是用户明确提出的需求，也是对抗数据锁定的核心论据。设计要点是**导出单元不是节点，而是子树**。

```
导出请求
  root: node_id（章节根） | tag | 当前图选择集
  scope: subtree | ego(depth=n) | selection
  options: {include_assets, include_edges, edge_style, frontmatter, split}
        ↓
  ExportPlan（纯函数，可单测，不写盘）
        ↓
  写盘：一个 .md 文件 或 目录 + index.md
```

**ExportPlan 是纯函数**，输入 `(Subgraph, Options)`，输出 `FilePlan[]`。这样"导出内容对不对"可以完全脱离文件系统测试——和 `reduce/project` 一样的原则。

##### 目录与文件布局（默认）

```
export/2026-11-24-Agent设计/
  index.md                    # 章节导览 + 子节点目录
  assets/
    <blake3[0..8]>.jpg        # 内容寻址短名，避免中文/重名问题
  01-xxx.md
  02-yyy.md
```

单文件模式（`split=false`）只产出一个 `.md`，资产仍在 `assets/`。**永不 base64 内嵌**：Markdown 体积会爆炸，编辑器会卡，diff 会变成垃圾。

##### Markdown 结构（frontmatter + 正文）

```markdown
---
id: 01JC8ZK3M4N5P6Q7R8S9T0V1W2
title: Agent 设计要点
kind: note
level: 1
tags: [agent, design]
created: 2026-11-24T20:10:37+08:00
updated: 2026-11-24T21:02:11+08:00
source: 手写笔记 3 页
---

# Agent 设计要点

正文……

![手写原稿 P1，OCR 置信度 0.83](assets/1a2b3c4d.jpg)

## 相关

- **part_of** → [[知识库总览]]
- **prerequisite_of** → [[Prompt 基础]]
```

四条规则：

1. **frontmatter 保留 `id`**：这是往返（导出后重新导入）能对上同一节点的唯一依据。没有它，导出即永久脱离图。
2. **边渲染为文末 `## 相关` 列表**，用 `[[标题]]` 或 `[标题](02-yyy.md)`——`edge_style` 选项切换。方向与 `rel` 都写出来，否则语义丢失。
3. **图片路径相对**，文件名用 blake3 前 8 位；图注优先 `caption`，为空则用 `derived` 的 engine/confidence 生成一句中性说明。
4. **`ord` 决定图片与子节点的排列顺序**；`scope=subtree` 时子节点按 `level` 分层输出为标题层级（`##`/`###`），而非一堆平级文件。

##### 与 Obsidian 的关系

`edge_style: wikilink` 时输出 `[[...]]`，可直接放进 Obsidian vault。代价是：**Obsidian 不认 `rel` 语义**，所有边都会退化成一个裸链接。所以：

- 导出到 Obsidian 时，把 `rel` 写在链接**后面的括号里**：`[[Prompt 基础]]（prerequisite_of）`，人读得懂，Obsidian 也不会解析错。
- 若用户要"Obsidian 原生双链体验"，只能牺牲关系类型，或改用 Dataview 内联字段 `[rel:: prerequisite_of]`。**这个取舍写进导出选项，不做隐式猜测。**

##### 为什么导出必须现在做，不能留到 v2

- 它是"本地优先"的**可验证承诺**：用户能随时带走数据，"云"才不是威胁。
- 它是**测试资产**：`ExportPlan` 的纯函数测试能反过来验证图结构的完整性（有没有悬空边、有没有丢图）。
- 它成本极低：一个纯函数 + 一个写盘循环，约 200 行。放到 v2 做，那时图里已经堆了半年的脏数据，导出的坑会变成"要不要为历史数据补 caption/ord"的迁移问题。

---

## 10. 同步演进（三阶段）

| 阶段 | 做什么 | 增量成本 |
|---|---|---|
| v1 单机 | 只写 `events`，带 `device_id`，不做同步 | ≈0 |
| v2 多端 | 客户端上传 `(device_id, seq)` 之后的批次；服务端按 `hlc` 排序广播；本地按 §5 策略重放 | 一个无状态服务 + 游标表 |
| v3 协作 | 仅正文引入 Yjs/Loro，图结构仍是 op log | 按需 |

v1 现在就要定的协议字段：`device_id`（设备身份，首次启动生成 UUID 存 `meta` 表）、`hlc`、`events.id`（ULID，跨设备幂等去重）。**只有这三个字段是同步的必需品**，其余都可以后补。

资产同步另外一条：`blake3` 是天然的跨设备去重键，所以 v2 同步资产只需上传服务端缺失的哈希，**不需要设计版本号或冲突策略**。

---

## 11. 里程碑

> 标注 ✅ 的项已在本 demo 里被验证过（实现语言是 Node，不是 Rust，但契约一致）。

### M1｜写入路径 + 迁移 + 树渲染（3–4 天）
- Tauri 壳、`sqlx::migrate!`、三条迁移（init / fts / vec）
- `GraphRepository` + `EventStore` + `reduce/project` 纯函数 ✅
- **`tree.rs`：`list_trees` / `tree_of` / `ancestors_of`（内存邻接表 + DFS）** ✅
- 手动建点建树（dev 面板），300 个假节点渲染成可折叠的树 ✅
- **验收**：① `replay()` 不变量测试通过 ✅；② 迁移在空库与旧快照上都能正跑；③ 300 节点树展开 <100ms、折叠无闪烁；④ 前端只有 `bindings.ts` 里的类型，无手写 IPC 字符串

### M2｜真正的闭环（5–7 天）
- 拖图入窗（**支持一次拖入多张**）→ blake3 内容寻址（重复图命中零新增）→ `jobs` 队列 → 本地 OCR → `ModelGateway`（key 进 Keychain）→ Schema 约束的 JSON → Inbox 卡片 → 确认入库 ✅
- Inbox 卡片里就要能看到**原图 + 提取文本并排**，并允许设 `primary` / 加 `caption`——否则"文字不如图清楚"的需求在第一次使用时就没被满足 ✅
- **确认入库时让用户选"挂到哪棵树/哪个节点下"**（而不是审阅候选边）。默认可留空 → 进"未归类"，之后靠拖拽归位。
- 失败重跑、崩溃恢复（杀掉进程重启后 job 继续）✅
- **验收**：① 同一张图拖两次，第二条走 Inbox 标"重复" ✅；② 一次拖 3 张图能成为一个节点的 3 个 `supporting` 资产且顺序正确 ✅；③ 处理中断电重启后不丢 job ✅；④ `usage_events` 有正确 token 记账 ✅

### M3｜检索、树可用性与导出（5–6 天）
- 混合检索（FTS 单字切分 + vec + 关系距离，RRF）✅；`captions` 进 FTS 第三列 ✅
- **树的三档视图**（<50 全展开 / 50–500 折叠 / >500 搜索优先）、层级缩进、类型图标、子节点计数、inbox 状态描边、有图角标 ✅
- **拖拽挂载 + 环检测**（`node.move`）✅
- **导出 `ExportPlan`（领域树 → Markdown + assets）**，含 `edge_style` 两种、`split` 两种 ✅
- golden set 评测脚本
- **验收**：① 中文 1 字/2 字/3 字查询都有结果 ✅；② 5000 节点树首次展开 <300ms；③ 导出一个含 3 张图的树，产物在 Obsidian/Typora 打开图能正常显示、`## 相关` 关系可读 ✅；④ 评测脚本给出可比较的数字，且改 prompt 后能看出涨跌

### M4｜树的可扩展性（新增，v2 之后）
- **一棵树内的"大板块"横向分组**：用户提到"具体的什么大板块"。当前只有纵向层级，横向分组未设计。
- 多归属（一个节点属于两棵树）的 UI 约定与视图表达
- 虚拟滚动（单树 > 2000 行时 DOM 会卡）
- **`order_key` 与同级排序**：让拖拽的 before/after 名副其实（v4 欠下的债，见 ADR-0010）

### M5｜模型接入与效果度量（新增，v3 之后）
- **配一个真模型**跑一轮，比较 `localSummary` 与模型总结，定下"什么样的总结算合格"。
- **归类命中率**：埋点记录"建议的父节点 == 用户最终选的父节点"，这是 `suggestHome` 唯一有意义的指标。
- **总结的可重跑性**：同一份 `raw_text` 重跑两次，差异应符合"同一份内容的不同讲法"，而不是"两次说的是不同的事"。
- 用量与成本可见（`usage_events` 已经有表，界面上还没有地方看）。

### M6｜工作台的剩余件（新增，v4 之后）
按 ADR-0010 的"再补 8 个功能"优先级，v1 内已完成的是右键菜单/面包屑/收藏/颜色/空状态；剩下这些按需排：

- **⌘K 命令面板**（跳节点、新建、切换树、导出，一个入口收编所有动作）
- **最近打开**（侧栏一块，`localStorage` 记最近 10 个节点 id，不上后端）
- **`@` 节点引用**（composer 里输入 `@` 弹出节点选择，落成跳转 chip；先只做跳转，不做双向链接）
- **批量选择与多选拖拽**（需要先有 `order_key`，否则多选拖拽的语义说不清）
- **历史版本 / 撤销栈**（op log 已经能重放，缺的是"反做一条命令"的 UI）
- **`< 1024px` 的详情栏浮层化**（`⌘J` 唤出；现在只有宽度下限，没有断点行为）
- **处理时间 > 10 秒时的"投递-通知"模式**（composer 立刻返回，后台完成后在未归类区亮起来）

### 顺手补齐（便宜但漏了很贵）
`schema_migrations` 双记、结构化本地日志（`tracing` + 滚动文件）、Tauri updater 签名、崩溃后 `jobs` 恢复扫描、资产占用可见（设置页显示 assets 体积）、资产 GC（无引用且无派生依赖才删）。

---

## 12. 风险清单

| 风险 | 触发信号 | 缓解 |
|---|---|---|
| **树太深，读不动** | 平均深度 > 5 层，用户频繁折叠又展开 | 层级靠缩进 + 折叠，超深时提示"拆成两棵树"；M4 的板块视图是解药 |
| **一棵树太大，滚动卡** | 单树 > 1000 节点，滚动掉帧 | 折叠默认只展开 2 层；M4 加虚拟滚动；搜索优先于浏览 |
| **误拖导致结构错乱** | 用户回报"我的笔记不见了" | `node.move` 可重放、可逆向；UI 上立刻可撤销；被拖走时源树应有视觉反馈 |
| **环导致节点消失** | 树里少节点但列表计数对不上 | 写入侧 `would_cycle` + 读路径 `seen` 集合双保险；合并也要判环（见 §5） |
| **拖拽落点的 before/after 是假的** | 用户说"我拖到上面，它却挂到里面去了" | v1 承认：没有 `order_key`，before/after 等价于 into。触发即做 `order_key`（fractional index）进 op log，见 ADR-0010 |
| **自动展开把树刷成一片** | 拖动时整棵树不断展开/收回 | 触发条件收窄到"有子节点 且 折叠中"；`dragleave` 100ms 防抖；**展开后不收回**；`body.dragging` 禁掉所有过渡 |
| **三栏在小屏上挤死** | < 1280px 时主区标题全是省略号 | 宽度有硬上下限（导航 200 / 详情 320 / 主区 420）；< 1024px 详情栏收 0 用 `⌘J` 唤出；< 880px 导航收成 56px 图标条 |
| **composer 一次提交 9 张图 + 长文** | 请求体过大、OCR 排队很久 | `readJson` 上限 40MB；单张 ≤10MB；4 步 stepper 如实反映排队；失败只回滚该步，**原始数据永不回滚** |
| **总结把原意改掉了** | 用户说"这跟我写的不一样" | `raw_text` 永不覆盖、原文永远可展开、`node.summarized` 只改 `body_md`；总结 prompt 明确"原文没有的一个字都不加"；不满意就重跑 |
| **建议把人带偏** | 用户频繁点"换一个" | 建议必须带理由（`reason`），不显示置信度；`via=local` 时理由写"字面重合度"，让用户知道这是笨办法 |
| **没有模型时体验塌陷** | 没配 key 的用户觉得"没什么用" | 本地兜底能跑通闭环（OCR + 规则归类 + 规则总结），并在界面上标"本地模式"，不假装有模型 |
| 关系词表被 AI 撑爆 | `SELECT rel, COUNT(*) FROM edges GROUP BY rel` 出现长尾 | Schema 用 `enum` 约束 rel，非法值直接拒收；且已不进主流程 |
| 资产体积失控 | assets 目录 > 数 GB，用户抱怨磁盘 | 设置页显示占用；原图不主动删，但可选生成 WebP 派生用于展示；重复图靠内容寻址天然去重 |
| OCR 质量差导致文本不可用 | 待确认页用户大幅改写标题 | 原图永远在 + 图注纠错位 + `asset_derivations` 可替换引擎重跑；`raw_text` 保的是 OCR 结果本身，改标题不改原文 |
| 事件表无限膨胀 | `events` 单表 > 500 万行 | v1 不必管；触发时按 `month` 分区或归档到 `events_archive`，投影不受影响 |
| sqlite-vec 扩展加载摩擦 | 建池即失败 | 退路 `rusqlite` + `spawn_blocking`，只动 `infra/db/pool.rs` |
| 迁移把旧库写坏 | 用户升级后闪退 | 升级前自动 `VACUUM INTO` 冷备一份带版本号的 `.bak`；`migrate()` 用 `PRAGMA table_info` 判列后再 `ALTER`，可重复执行 |
| BYOK 劝退非技术用户 | 待确认页空转、留存低 | v1 接受；v2 用 `ModelGateway` 加"内置额度"档，无需改业务代码 |

---

## 13. 已定 / 待定

### 已定（2026-11-24）

1. **主键 = ULID**：26 位 Crockford base32，字典序即时间序，可直接 `ORDER BY id`，调试时肉眼可读时间。不选 UUIDv7 是因为 ULID 的 base32 编码更短且无连字符，日志与 URL 里更省事。
2. **一个节点支持多张图**：`primary` 至多一张 + 任意 `supporting`，`ord` 定顺序，`caption` 可编辑。理由见 §6.5.2——图片是内容本体，不是附件。
3. **导出以"章节子树"为单位，Markdown 格式**：见 §9.2。`edge_style` 提供 `wikilink` / `relative` 两种，Obsidian 兼容作为**显式选项**而非默认。

### 已定（2026-11-25）

4. **主视图是多领域知识树，不是力导向图**：树 = `edges(rel='part_of')` 的传递闭包，不新增 `parent_id`。理由与代价见 [ADR-0008](adr/0008-multi-domain-trees.md)。
5. **拖拽挂载是一等命令 `node.move(id, parentId)`**：`parentId=null` 表示摘下成新树；防环在应用层做（`descendantsOf`），不在 SQL 里做。
6. **受控关系词表退居二线**：`RELS` 8 词与候选边机制保留，但不进主流程、不在主视图渲染。ADR-0005 的"Inbox 闸门"仍然有效，闸门内容从"审阅候选边"变成"确认归类"。
7. **一棵树内暂不做"大板块"横向分组**：层级用 `part_of` 深度表达，`level` 字段只作视觉权重。若深度超过 5 层变成常态，再单独设计板块（见 ADR-0008 的"重新审视"）。

### 已定（2026-11-25 · v3）

8. **原始数据与展示正文是两列**：`raw_text` 只增不改（写入必须 `startsWith` 当前值），`body_md` 是给人读的那份，`summary_at` 非空表示它是总结。理由与代价见 [ADR-0009](adr/0009-raw-text-vs-summary.md)。
9. **总结是用户勾选的**，不是系统默认行为：`POST /api/inbox/:id/accept {summarize:true}` 才入队 `summarize`；详情页也有单独的重跑按钮。没配模型时 `localSummary` 兜底，并诚实标注"没有经过模型改写"。
10. **归类建议不进 op log**：`node_advice` 是普通表，`replayCheck` 不比对、重建时清掉重算。判据是"op log 里只放发生过的事实，不放系统当时的看法"。
11. **界面不暴露实现细节**：关系词表、置信度、来源、层级、创建/更新时间全部移出界面。判据：**任何出现在界面上的字段，用户都必须能对它做出一个动作**。
12. **Markdown 渲染器自己写**：`src/markdown.tsx` 约 180 行，输出 React 元素树，不用 `dangerouslySetInnerHTML`，链接只放行 `https?:|mailto:|#|/`。

### 已定（2026-11-25 · v4）

13. **工作台是三栏可调布局**：导航 `200–420`（默认 260）、详情 `320–640`（默认 380）、主区 `min-width:420`；分隔条视觉 1px / 命中区 9px / hover 延迟 300ms 才亮 / 双击复位 / 键盘可调；宽度只写 `localStorage`（不进 op log），且只在 `pointerup` 写。理由见 [ADR-0010](adr/0010-workspace-layout-and-composer.md)。
14. **「待确认」不再是一个页面，是一种状态**：`InboxPane`/`InboxCard`/`CaptureDialog` 三个组件删除；未归类并入左侧栏底部（`/api/loose`：既无 active `part_of` 父边、也无子节点）；建议归类的 `suggestbar` 留在详情页。
15. **录入是常驻 composer，不是弹窗**：图片与文字同组提交（`POST /api/capture` 按 `group` 合并 → `ingestGroup`）；`⌘/Ctrl+Enter` 提交；4 步 stepper；上限 9 张 / 10MB；拖整窗文件交给 composer 变成 chip，**不直接提交**。
16. **树行 26px、缩进分段、拖拽三段热区、500ms 自动展开**：`paddingLeft = 8 + min(depth,4)*16 + max(0,depth-4)*6`；层级靠明暗（`d1/d2/d3`）不靠字重；引导线只 hover 显示；`before/into/after` 三段 + "离中心 <6px 判 into"；自动展开条件"有子节点 且 折叠中"，`dragleave` 100ms 防抖，**展开后不收回**。
17. **颜色受控、收藏进 op log**：`nodes.color` 只接受 8 个调色板 key（`NODE_COLORS`），非法值在 reduce 里拒；颜色只给树根与一级节点用（depth≥2 继承）；`node.recolored` 与 `node.starred` 都**不改 `updated_at`、不重建 FTS**。
18. **右键菜单只放六项**：颜色 / 收藏 / 移动到… / 在此新建子节点 / 重命名 / 删除。**不做"复制链接"**——还没有 `tangram://` 协议，菜单里放一个点了没反应的项比没有更糟。

### 仍待定（不阻塞 M1）

- **拖拽的同级排序（`order_key`）**：`nodes` 没有顺序列，所以 before/after 现在等价于 into。这是 v4 的**已知谎**，触发条件见 ADR-0010 的"重新审视"。真做需要 fractional index 进 op log。
- **多归属**：数据层允许一个节点有多条 `part_of`，`treeOf()` 只取第一条；UI 也只提供单父挂载。放开前必须先定"拖过去是加父还是换父"。
- **老库的 `raw_text` 回填**：v3 之前的节点 `raw_text` 为空、`body_md` 里混着 OCR 原文。没有做回填——分不清哪段是模型写的、哪段是 OCR 出的。第一次总结会以 `body_md` 为材料，这是可接受的降级。
- **候选边是否停掉**：现在仍在生成、仍在库里，但详情页不展示、导出不渲染。若长期无人使用，应在某次清理里停止。
- 图注（`caption`）是否也参与 embedding？（若参与，改图注需触发重嵌，成本要评估）
- `scope=subtree` 导出时，跨出子树的边如何表示：裁剪掉，还是渲染为"外部链接"占位？倾向后者，但需要定一个 `[[外部: 标题]]` 约定。
- 是否需要"导出为单个 HTML（图片内嵌 data URI）"用于分享？这会与"永不 base64"冲突，但分享场景确实需要单文件。倾向做成独立的 `share` 导出通道，与备份通道分开。
- 折叠状态是否持久化？v1 只是内存（刷新回到默认层级），因为它是"视角"不是"知识"，不该进事件流。若用户抱怨再存 `localStorage`。
