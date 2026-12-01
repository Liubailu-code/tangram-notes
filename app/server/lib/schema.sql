-- Tangram · v1 schema
-- 与 docs/architecture.md §4 一一对应。所有表都由 projection 写入，
-- 唯一例外：FTS 索引表（因为中文切分在应用层做，SQL 触发器写不出来）。

PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---------- 事件日志：唯一真相源 ----------
CREATE TABLE IF NOT EXISTS events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,          -- ULID，跨设备幂等去重
  hlc        TEXT NOT NULL,                 -- 定宽十六进制，字典序即时间序
  device_id  TEXT NOT NULL,
  actor      TEXT NOT NULL,                 -- user | ai | system
  kind       TEXT NOT NULL,
  target_id  TEXT,
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_hlc ON events(hlc);
CREATE INDEX IF NOT EXISTS idx_events_tgt ON events(target_id, seq);

-- ---------- 投影：可查询的物化视图 ----------
CREATE TABLE IF NOT EXISTS nodes (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'note',
  is_folder   INTEGER NOT NULL DEFAULT 0,
  level       INTEGER NOT NULL DEFAULT 0,
  title       TEXT NOT NULL DEFAULT '',
  -- body_md 是"给人读的那一份"：AI 总结出来的 Markdown。
  -- 没有总结时，它就退化为原始文本（所以老数据与纯文本录入不需要特判）。
  body_md     TEXT NOT NULL DEFAULT '',
  -- raw_text 是"原始数据"：OCR 出来的字、或者用户粘贴的原文。
  -- 一旦写入就永不覆盖 —— 总结可以重跑，原文只有一份。
  raw_text    TEXT NOT NULL DEFAULT '',
  asset_captions TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'inbox',   -- inbox | active | archived
  origin      TEXT NOT NULL DEFAULT 'human',
  confidence  REAL,
  -- summary_at 非空表示 body_md 是 AI 总结的产物；为空表示 body_md 还只是原文。
  -- UI 用它决定是否展示"生成总结"按钮（而不是靠 confidence 之类的内部字段）。
  summary_at  INTEGER,
  -- color 只给"树的根和一级子节点"用，更深层继承父色（不在库里展开继承）。
  -- 取值是受控调色板里的键（domain.mjs 的 NODE_COLORS），不是任意 HEX。
  color       TEXT,
  -- 收藏。收藏是用户意图，属于事实，所以进 op log（建议那种推测才不进）。
  starred_at  INTEGER,
  hlc         TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_nodes_st ON nodes(status, updated_at);

CREATE TABLE IF NOT EXISTS edges (
  id          TEXT PRIMARY KEY,
  src_id      TEXT NOT NULL REFERENCES nodes(id),
  dst_id      TEXT NOT NULL REFERENCES nodes(id),
  rel         TEXT NOT NULL,
  directed    INTEGER NOT NULL DEFAULT 1,
  weight      REAL NOT NULL DEFAULT 1.0,
  status      TEXT NOT NULL DEFAULT 'candidate', -- candidate | active | rejected
  origin      TEXT NOT NULL DEFAULT 'ai',
  confidence  REAL,
  hlc         TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  UNIQUE (src_id, dst_id, rel)
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_id, rel) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_id, rel) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS node_tags (
  node_id    TEXT NOT NULL REFERENCES nodes(id),
  tag        TEXT NOT NULL,
  hlc        TEXT NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (node_id, tag)
);

CREATE TABLE IF NOT EXISTS node_redirects (
  from_id TEXT PRIMARY KEY,
  to_id   TEXT NOT NULL,
  hlc     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id         TEXT PRIMARY KEY,
  hash       TEXT NOT NULL UNIQUE,     -- 内容寻址：算法见 meta.hash_algo
  mime       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  width      INTEGER,
  height     INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node_assets (
  node_id    TEXT NOT NULL REFERENCES nodes(id),
  asset_id   TEXT NOT NULL REFERENCES assets(id),
  role       TEXT NOT NULL,            -- primary | supporting | thumb | ocr_pre
  ord        INTEGER NOT NULL DEFAULT 0,
  caption    TEXT,
  hlc        TEXT NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (node_id, asset_id, role)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_node_primary ON node_assets(node_id)
  WHERE role = 'primary' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_node_assets_node ON node_assets(node_id, ord);

CREATE TABLE IF NOT EXISTS asset_derivations (
  asset_id   TEXT NOT NULL REFERENCES assets(id),
  kind       TEXT NOT NULL,            -- ocr_text | thumb | crop
  engine     TEXT NOT NULL,
  engine_ver TEXT,
  text       TEXT,
  confidence REAL,
  job_id     TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (asset_id, kind, engine, engine_ver)
);

-- ---------- AI 归类建议（不是知识，不进 op log） ----------
-- 为什么单独一张表而不是走事件：
--   建议是**可以被丢弃的推测**，用户关掉提示就没了，重放它没有意义；
--   而 op log 里每一条都必须是"发生过的事实"。把两者混在一起会让
--   replay 不可比（模型今天给的建议和昨天不一样，但历史不该变）。
-- 一张只按 node_id upsert 的小表，足够。
CREATE TABLE IF NOT EXISTS node_advice (
  node_id    TEXT PRIMARY KEY REFERENCES nodes(id),
  parent_id  TEXT,
  root_id    TEXT,
  reason     TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0,
  via        TEXT NOT NULL DEFAULT 'local',
  created_at INTEGER NOT NULL
);

-- ---------- 收藏夹（用户自己的文件柜，不是知识本身） ----------
-- 为什么不用 nodes 表：
--   nodes 是"知识"，归位靠 part_of 边（一棵树只能有一个父）。
--   收藏夹是"我怎么摆我的书架"，可以有嵌套、可以把同一条笔记放进两个夹子，
--   删掉夹子不该影响笔记。两者生命周期不同，硬塞进 nodes 会让 part_of 语义分裂。
-- 为什么这里有 parent_id 列（而 nodes 没有，见 ADR-0008）：
--   收藏夹不是知识图，不需要多归属、不需要环检测的通用性，
--   它就是一棵很小的、用户手搭的树。parent_id 让"移动夹子"是一次 UPDATE。
CREATE TABLE IF NOT EXISTS collections (
  id         TEXT PRIMARY KEY,
  parent_id  TEXT REFERENCES collections(id),
  title      TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,   -- 1 = 内置的「收藏」夹，只它读 starred_at
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_collections_parent ON collections(parent_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id TEXT NOT NULL REFERENCES collections(id),
  node_id       TEXT NOT NULL REFERENCES nodes(id),
  created_at    INTEGER NOT NULL,
  deleted_at    INTEGER,
  PRIMARY KEY (collection_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_collection_items_node ON collection_items(node_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS jobs (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  dedupe_key TEXT,
  payload    TEXT NOT NULL,
  status     TEXT NOT NULL,            -- queued | running | done | failed | dead
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_after  INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(status, run_after);

CREATE TABLE IF NOT EXISTS usage_events (
  id           TEXT PRIMARY KEY,
  ts           INTEGER NOT NULL,
  provider     TEXT NOT NULL,
  model        TEXT NOT NULL,
  task         TEXT NOT NULL,
  in_tokens    INTEGER,
  out_tokens   INTEGER,
  cost_micros  INTEGER,
  request_hash TEXT
);

-- ---------- 全文检索（CJK 单字切分，写入前由应用层分段） ----------
CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(
  node_id UNINDEXED,
  title,
  body,
  captions,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- Receipts are infrastructure state, retained across restarts for safe HTTP retries.
CREATE TABLE IF NOT EXISTS capture_requests (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_dedupe ON jobs(dedupe_key, status);

-- Agent executions are operational state, separate from knowledge events.
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, node_id TEXT, profile_id TEXT,
  model TEXT, status TEXT NOT NULL, steps_json TEXT NOT NULL DEFAULT '[]',
  context_json TEXT NOT NULL DEFAULT '[]', error TEXT, started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_node ON agent_runs(node_id, started_at);

-- Durable, replayable extraction evidence and generated drafts.
CREATE TABLE IF NOT EXISTS note_materials (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id), kind TEXT NOT NULL,
  text TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', engine TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_material_node ON note_materials(node_id,created_at);
CREATE TABLE IF NOT EXISTS note_drafts (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id), title TEXT NOT NULL,
  body_md TEXT NOT NULL, base_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_draft_node ON note_drafts(node_id,created_at);
CREATE TABLE IF NOT EXISTS processing_tasks (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id), source_json TEXT NOT NULL,
  status TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'materials', state_json TEXT NOT NULL DEFAULT '{}',
  snapshot_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, run_after INTEGER NOT NULL,
  error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_processing_ready ON processing_tasks(status,run_after);
CREATE TABLE IF NOT EXISTS model_requests (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, day TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_day ON model_requests(day);

CREATE INDEX IF NOT EXISTS idx_capture_requests_created ON capture_requests(created_at);
