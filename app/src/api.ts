import { stripBrokenHighlight } from "./search-snippet-helper";
// 前端唯一的后端出口。所有 fetch 都走这里，组件里不出现 URL 字符串。
// 对应设计里的「typed IPC」：真实项目里这些类型应该由 Rust 侧生成（tauri-specta），
// demo 里用 TS interface 手工镜像，形状与 api.mjs 一一对应。

export interface RelInfo {
  rel: string;
  zh: string;
  directed: boolean;
  color: string;
}

export interface Stats {
  nodes: number;

  inbox: number;
  edges: number;
  candidates: number;
  assets: number;
  events: number;
  bytes: number;
  device_id: string;
  last_seq: number;
}

export interface GraphNode {
  id: string;
  kind: string;
  isFolder?: boolean;
  hasContent?: boolean;
  level: number;
  title: string;
  /** 树里展示的那一份：有总结就是总结，没有总结就是原文 */
  body_md: string;
  /** 原始数据（OCR 出的字 / 用户粘贴的原文）。永不覆盖，只在详情页折叠展示 */
  raw_text: string;
  has_raw: boolean;
  /** body_md 是否来自 AI 总结 */
  summarized: boolean;
  summary_at: number | null;
  /** 标记色：受控调色板键（null = 没有颜色）。深层节点由 UI 继承父色 */
  color: string | null;
  starred: boolean;
  starred_at: number | null;
  status: string;
  origin: string;
  confidence: number | null;
  created_at: number;
  updated_at: number;
  degree: number;
  depth?: number;
  asset_captions?: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  rel: string;
  directed: boolean;
  weight: number;
  status: "candidate" | "active";
  origin: string;
  confidence: number | null;
  created_at: number;
}

export interface NodeAsset {
  node_id: string;
  asset_id: string;
  role: string;
  ord: number;
  caption: string | null;
  url: string;
}

/** 一条归类建议：agent 认为该挂到哪，但还没真的挂 */
export interface HomeSuggestion {
  parentId: string | null;
  parentTitle: string | null;
  rootId?: string | null;
  rootTitle?: string | null;
  reason: string;
  confidence: number;
  via: string;
}

export interface NodeDetail {
  node: GraphNode;
  assets: NodeAsset[];
  edges: GraphEdge[];
  tags: string[];
  derivations: any[];
  materials?: {id:string;kind:string;text:string;engine:string|null;created_at:number}[];
  drafts?: {id:string;title:string;body_md:string;created_at:number}[];
  processing?: {status:string;stage:string;error:string|null}|null;
  redirect: any;
  suggestion: HomeSuggestion | null;
}

/** 收件箱里的一条：还没确认的素材 */
export interface InboxItemData {
  node: GraphNode;
  assets: NodeAsset[];
  suggestion: HomeSuggestion | null;
  /** 还在 OCR / 抽取中 —— 界面要显示"正在识别"而不是一个空白节点 */
  processing: boolean;
  jobCount: number;
}

/** 树视图里的一个节点：在 GraphNode 基础上补上树的位置信息 */
export interface TreeNode extends GraphNode {
  parentId: string | null;
  depth: number;
  childCount: number;
}

export interface TreeRoot {
  id: string;
  title: string;
  kind: string;
  level: number;
  color: string | null;
  childCount: number;
  updated_at: number;
  size: number;
}

/** 面包屑的一段 */
export interface PathSeg {
  id: string;
  title: string;
  level: number;
  color: string | null;
}

/** 调色板的一项（由 /api/bootstrap 下发，前端不硬编码色值） */
export interface PaletteColor {
  key: string;
  zh: string;
  hex: string;
}

export interface TreeList {
  trees: TreeRoot[];
  /** 还没有挂到任何树上的孤立节点（"未归类"） */
  loose: TreeRoot[];
  total: number;
  looseTotal: number;
}

export interface TreeView {
  root: TreeNode | null;
  nodes: TreeNode[];
  truncated: boolean;
  ancestors: { id: string; title: string; level: number }[];
}

export interface SearchHit {
  node: GraphNode;
  score: number;
  from: number[];
  snippet: string | null;
}

/** 收藏夹（可嵌套，像文件系统）。内置的「收藏」夹 isDefault=true，内容是星标。 */
export interface Collection {
  id: string;
  parentId: string | null;
  title: string;
  isDefault: boolean;
  depth: number;
  childCount: number;
  itemCount: number;
  createdAt: number;
}

export interface CollectionList {
  collections: Collection[];
  starredCount: number;
}

export interface CollectionView {
  collection: { id: string; title: string; isDefault: boolean; parentId: string | null } | null;
  items: GraphNode[];
}

export type ModelProfile = {id:string;name:string;protocol:"openai-compatible"|"anthropic";baseUrl:string;model:string;hasKey?:boolean;keyHint?:string|null;vision?:boolean;jsonMode?:boolean;tokenField?:string};
export type ModelConfig = {profiles:ModelProfile[];defaults:{capture:string;summarize:string}};

class ApiError extends Error {
  code: string;
  details: any;
  constructor(code: string, message: string, details?: any) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers || {}) },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError("bad_response", text.slice(0, 200));
  }
  if (!res.ok) {
    const e = body?.error || {};
    throw new ApiError(e.code || String(res.status), e.message || res.statusText, e.details);
  }
  return body as T;
}

const get = <T,>(p: string) => req<T>(p);
const post = <T,>(p: string, b?: any) => req<T>(p, { method: "POST", body: JSON.stringify(b ?? {}) });
const patch = <T,>(p: string, b?: any) => req<T>(p, { method: "PATCH", body: JSON.stringify(b ?? {}) });
const del = <T,>(p: string) => req<T>(p, { method: "DELETE" });

export const api = {
  models: () => get<ModelConfig>("/api/models"),
  saveModel: (b:any) => post<ModelProfile>("/api/models/profiles",b),
  modelDefaults: (b:any) => post<ModelConfig>("/api/models/defaults",b),
  deleteModel: (id:string) => post<ModelConfig>("/api/models/profiles/"+encodeURIComponent(id)+"/delete"),
  testModel: (id:string) => post<{ok:boolean;model:string}>("/api/models/test",{profileId:id}),
  agentRun: (id:string) => get<any>("/api/agent/runs/"+encodeURIComponent(id)),
  bootstrap: () =>
    get<{
      stats: Stats;
      relations: RelInfo[];
      kinds: string[];
      levels: number[];
      colors: PaletteColor[];
      llm: any;
      feature: any;
    }>("/api/bootstrap"),

  graph: (opts: { candidates?: boolean; limit?: number } = {}) =>
    get<{ nodes: GraphNode[]; edges: GraphEdge[] }>(
      `/api/graph?candidates=${opts.candidates ? 1 : 0}&limit=${opts.limit ?? 1500}`
    ),

  subgraph: (seed: string, opts: { depth?: number; candidates?: boolean } = {}) =>
    get<{ nodes: GraphNode[]; edges: GraphEdge[] }>(
      `/api/subgraph?seed=${encodeURIComponent(seed)}&depth=${opts.depth ?? 2}&candidates=${
        opts.candidates ? 1 : 0
      }`
    ),

  node: (id: string) => get<NodeDetail>(`/api/nodes/${encodeURIComponent(id)}`),

  // ---------- 树 ----------
  // 主视图的全部数据来源：领域树列表 / 单棵树展开 / 面包屑 / 挪位置
  trees: () => get<TreeList>("/api/trees"),

  tree: (rootId: string, opts: { limit?: number } = {}) =>
    get<TreeView>(`/api/trees/${encodeURIComponent(rootId)}?limit=${opts.limit ?? 5000}`),

  ancestors: (id: string) =>
    get<{ ancestors: { id: string; title: string; level: number }[] }>(
      `/api/nodes/${encodeURIComponent(id)}/ancestors`
    ),

  /** 完整路径（根 → 自己）。面包屑与"建议归入 A / B"用 */
  pathOf: (id: string) => get<{ path: PathSeg[] }>(`/api/nodes/${encodeURIComponent(id)}/path`),

  /** 侧栏收藏区 */
  stars: () => get<{ items: GraphNode[] }>("/api/stars"),

  /** 侧栏「未归类」区（取代原来的独立「待确认」页） */
  loose: () => get<{ items: InboxItemData[] }>("/api/loose"),

  /** 给一棵树/一个节点上标记色。color=null 表示去掉 */
  setColor: (id: string, color: string | null) =>
    post<{ events: string[]; color: string | null }>(`/api/nodes/${encodeURIComponent(id)}/color`, { color }),

  setStar: (id: string, starred: boolean) =>
    post<{ events: string[]; starred: boolean }>(`/api/nodes/${encodeURIComponent(id)}/star`, { starred }),

  /** 拖拽挂载的唯一写入口。parentId=null 表示摘成一棵新树 */
  moveNode: (id: string, parentId: string | null) =>
    post<{ events: string[] }>(`/api/nodes/${encodeURIComponent(id)}/move`, { parentId }),

  // ---------- 收藏夹 ----------
  // 与"星标"的区别：星标是"这个东西重要"，收藏夹是"我把它摆在哪个格子里"。
  // 收藏夹可以层层嵌套，一条笔记可以同时放进多个夹子。
  collections: () => get<CollectionList>("/api/collections"),
  collection: (id: string, opts: { limit?: number } = {}) =>
    get<CollectionView>(`/api/collections/${encodeURIComponent(id)}?limit=${opts.limit ?? 200}`),
  collectionsOfNode: (id: string) =>
    get<{ items: { id: string; title: string }[]; starred: boolean }>(
      `/api/nodes/${encodeURIComponent(id)}/collections`
    ),
  createCollection: (title: string, parentId: string | null = null) =>
    post<{ id: string }>("/api/collections", { title, parentId }),
  renameCollection: (id: string, title: string) =>
    patch<{ events: string[] }>(`/api/collections/${encodeURIComponent(id)}`, { title }),
  moveCollection: (id: string, parentId: string | null) =>
    post<{ events: string[] }>(`/api/collections/${encodeURIComponent(id)}/move`, { parentId }),
  deleteCollection: (id: string) => del<{ ok: boolean }>(`/api/collections/${encodeURIComponent(id)}`),
  addToCollection: (collectionId: string, nodeId: string) =>
    post<{ events: string[] }>(`/api/collections/${encodeURIComponent(collectionId)}/items`, { nodeId }),
  removeFromCollection: (collectionId: string, nodeId: string) =>
    del<{ events: string[] }>(
      `/api/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(nodeId)}`
    ),

  createNode: (b: any) => post<{ id: string }>("/api/nodes", b),
  updateNode: (id: string, b: any) => patch<{ events: number }>(`/api/nodes/${encodeURIComponent(id)}`, b),
  deleteNode: (id: string) => del<{ ok: boolean }>(`/api/nodes/${encodeURIComponent(id)}`),
  mergeNodes: (keepId: string, mergeIds: string[]) =>
    post<{ events: string[] }>(`/api/nodes/${encodeURIComponent(keepId)}/merge`, { mergeIds }),

  createEdge: (b: any) => post<{ id: string }>("/api/edges", b),
  confirmEdge: (id: string) => post<{ ok: boolean }>(`/api/edges/${encodeURIComponent(id)}/confirm`),
  rejectEdge: (id: string) => post<{ ok: boolean }>(`/api/edges/${encodeURIComponent(id)}/reject`),
  deleteEdge: (id: string) => del<{ ok: boolean }>(`/api/edges/${encodeURIComponent(id)}`),

  addTag: (id: string, tag: string) => post(`/api/nodes/${encodeURIComponent(id)}/tags`, { tag }),
  removeTag: (id: string, tag: string) =>
    del(`/api/nodes/${encodeURIComponent(id)}/tags/${encodeURIComponent(tag)}`),

  annotateAsset: (nodeId: string, assetId: string, caption: string, role: string) =>
    post(`/api/nodes/${encodeURIComponent(nodeId)}/assets/${encodeURIComponent(assetId)}/annotate`, {
      caption,
      role,
    }),
  makePrimary: (nodeId: string, assetId: string) =>
    post(`/api/nodes/${encodeURIComponent(nodeId)}/assets/${encodeURIComponent(assetId)}/make-primary`),
  detachAsset: (nodeId: string, assetId: string, role: string) =>
    post(`/api/nodes/${encodeURIComponent(nodeId)}/assets/${encodeURIComponent(assetId)}/detach`, { role }),

  inbox: () => get<{ items: InboxItemData[]; total: number }>("/api/inbox"),

  /**
   * 确认入库。这是主线上最重要的一次点击：
   *   parentId  放到哪（null = 未归类，之后还能拖）
   *   summarize 要不要让 agent 写一份总结
   */
  acceptInbox: (
    id: string,
    b: { parentId?: string | null; summarize?: boolean; title?: string } = {}
  ) => post<{ ok: boolean; summarize: boolean; parentId: string | null }>(`/api/inbox/${encodeURIComponent(id)}/accept`, b),
  rejectInbox: (id: string, b: any = {}) => post(`/api/inbox/${encodeURIComponent(id)}/reject`, b),
  acceptAll: (ids?: string[]) => post<{ accepted: number }>("/api/inbox/accept-all", { ids }),

  /** 用户主动让 agent 总结（可重跑；重跑会覆盖 body_md，原文不受影响） */
  summarize: (id: string, profileId?: string) => post<{ jobId: string; queued: boolean }>(`/api/nodes/${encodeURIComponent(id)}/summarize`,{profileId}),
  processNote: (id:string) => post<{queued:boolean;reason?:string}>(`/api/nodes/${encodeURIComponent(id)}/process`,{}),
  acceptDraft: (id:string,draftId:string) => post<{ok:boolean}>(`/api/nodes/${encodeURIComponent(id)}/drafts/${encodeURIComponent(draftId)}/accept`,{}),
  /** 重新算一次"该放哪" */
  suggestHome: (id: string) => post<HomeSuggestion>(`/api/nodes/${encodeURIComponent(id)}/suggest-home`),

  search: (q: string) => get<{ q: string; hits: SearchHit[] }>(`/api/search?q=${encodeURIComponent(q)}`),

  capture: (items: any[], requestId?: string, summarize = false, models: {captureProfileId?:string;summaryProfileId?:string} = {}) => post<{ results: any[] }>("/api/capture", { items, requestId, summarize, ...models }),
  transferCollectionItem: (nodeId: string, to: string, from: string | null = null) => post("/api/collections/transfer-item", { nodeId, to, from }),

  events: (since = 0) =>
    get<{ events: any[]; lastSeq: number }>(`/api/events?since=${since}&limit=100`),
  health: () => get<any>("/api/health"),
  jobs: () => get<any>("/api/jobs"),

  exportPlan: (b: any) => post<any>("/api/export/plan", b),
  exportRun: (b: any) => post<any>("/api/export/run", b),
};

export { ApiError };

/** 把文件读成 base64（不带 data: 前缀） */
export function fileToBase64(file: File): Promise<{ data: string; ext: string; mime: string; encoding: string }> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result || "");
      const comma = s.indexOf(",");
      const ext = "." + (file.name.split(".").pop() || "png").toLowerCase();
      resolve({ data: comma >= 0 ? s.slice(comma + 1) : s, ext, mime: file.type || "image/png", encoding: "base64" });
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function hasHighlightTag(snippet: string | null | undefined): boolean {
  return Boolean(snippet && stripBrokenHighlight(snippet).includes("<em>"));
}
