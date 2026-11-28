import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Collection,
  type InboxItemData,
  type PaletteColor,
  type Stats,
  type TreeList,
} from "./api";
import { useToasts, fmtBytes, errMsg, Menu, type MenuItem } from "./ui";
import { DetailPanel, ExportDialog, ParentPicker } from "./panels";
import { NavPane, createNodeInteractive } from "./tree";
import { Composer } from "./composer";
import { LoosePopover } from "./loose";
import { dragState } from "./drag";
import { shortcut } from "./platform";
import { NotebookWorkspace, useNotebookWorkspace } from "./notebook";
import {ModelsContext,ModelSettings,localModels} from "./models";
import { Resizer, useStoredWidth } from "./splitpane";

type Picked = { id: string; title: string } | null;

/**
 * 两栏工作台。
 *
 * 用户 m02852 的前三条把这个界面重新定义了：
 *   1. 「树结构的展示就放在左侧导航栏里面，不单独展开」
 *      → 树只长在左栏；主区不再有树控件。
 *   2. 「右侧则是一整块大屏幕内容，下面是可收起的笔记录入区」
 *      → 主区 = 阅读区（flex:1，可滚动）+ 底部 dock（固定）。
 *   3. 「未归类…做成一个圆形的按钮，点开后直接打开右侧的气泡类型的覆盖窗口」
 *      → 左栏底部圆钮 + 锚定气泡，不占版面。
 *
 * 所以现在只有两条竖向分隔：导航 | 主区。第三栏（详情）整个并进主区的阅读区，
 * 正文 measure 限制在 620px（中文 14px 一行 35–45 字）。
 *
 *  ┌────────────┬────────────────────────────────┐
 *  │ 搜索        │ 面包屑 / 星标 / 颜色            │
 *  │ 收藏夹(嵌套) │                                │
 *  │ 知识树(可折叠)│        阅读区（620px measure）   │
 *  │            │                                │
 *  │ ◉ 未归类 N  │────────────────────────────────│
 *  │            │ dock：图文收录与可选总结            │
 *  └────────────┴────────────────────────────────┘
 */

export function App() {
  const { push, node: toastNode } = useToasts();
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && window.innerWidth <= 700);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  useEffect(() => { const query = window.matchMedia("(max-width: 700px)"); const update = () => setCompact(query.matches); query.addEventListener("change", update); return () => query.removeEventListener("change", update); }, []);
  const [models,setModels] = useState(localModels);
  const [modelSettings,setModelSettings] = useState(false);
  useEffect(()=>{api.models().then(setModels).catch(()=>{});},[]);
  const [boot, setBoot] = useState<any>(null);

  const [trees, setTrees] = useState<TreeList | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [starred, setStarred] = useState<Set<string>>(new Set());
  const [loose, setLoose] = useState<InboxItemData[]>([]);
  const [activeRoot, setActiveRoot] = useState<string | null>(null);

  const notebook = useNotebookWorkspace();
  const selected = notebook.selected;
  const setSelected = notebook.select;
  const [composerVisible, setComposerVisible] = useState(() => { try { return localStorage.getItem("tangram.capture.visible") === "true"; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem("tangram.capture.visible", String(composerVisible)); } catch {} }, [composerVisible]);
  const [refreshKey, setRefreshKey] = useState(0);
  const lastServerSeq=useRef<number|null>(null);

  const [q, setQ] = useState("");
  const [hits, setHits] = useState<any[]>([]);

  /** 拖进来的文件交给 composer，让它和手打的内容合成同一条知识 */
  const composerAdder = useRef<((files: File[]) => void) | null>(null);
  const [dropping, setDropping] = useState(false);
  const [exportTarget, setExportTarget] = useState<{id:string; title:string} | null>(null);
  const [navReveal, setNavReveal] = useState<{id:string; nonce:number} | null>(null);
  const [jobs, setJobs] = useState<any>(null);
  const [health, setHealth] = useState<any>(null);
  const [picker, setPicker] = useState<{ current: string | null; cb: (p: Picked) => void } | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [expandCollectionId, setExpandCollectionId] = useState<string | null>(null);
  const [colMenu, setColMenu] = useState<{ id: string; x: number; y: number } | null>(null);

  /** 未归类气泡：锚在圆钮上 */
  const [looseOpen, setLooseOpen] = useState(false);
  const [looseAnchor, setLooseAnchor] = useState<HTMLElement | null>(null);
  const [looseDropping, setLooseDropping] = useState(false);

  /** composer 的"放到哪"，跟当前选中节点解耦：用户可能先选位置再写内容 */
  const [target, setTarget] = useState<{ id: string | null; title: string | null }>({ id: null, title: null });

  const nav = useStoredWidth("tangram.layout.nav", 280, 220, 440);

  // 拖拽结束的兜底：源条目可能在 drop 后立即从「未归类」列表里消失，
  // 此时不能只依赖源行的 onDragEnd，否则气泡会永远停在 dimmed。
  useEffect(() => {
    const reset = () => { setLooseDropping(false); setMobileNavOpen(false); };
    const start = () => { if (window.innerWidth <= 700) setMobileNavOpen(true); };
    const revealTabDestinations = (e: Event) => {
      if (dragState.tabSide && window.innerWidth <= 700 && (e as CustomEvent).detail.x <= 36) setMobileNavOpen(true);
    };
    window.addEventListener("tangram-drag-start", start);
    window.addEventListener("tangram-pointer-over", revealTabDestinations);
    window.addEventListener("tangram-pointer-end", reset);
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("tangram-drag-start", start);
      window.removeEventListener("tangram-pointer-over", revealTabDestinations);
      window.removeEventListener("tangram-pointer-end", reset);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
    };
  }, []);
  const dragDepth = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const palette: PaletteColor[] = boot?.colors ?? [];

  /* ---------------- 数据加载 ---------------- */
  const loadSide = useCallback(async () => {
    try {
      const [t, c, l, s] = await Promise.all([api.trees(), api.collections(), api.loose(), api.stars()]);
      setTrees(t);
      setCollections(c.collections);
      setStarred(new Set(s.items.map((n) => n.id)));
      setLoose(l.items);
      setActiveRoot((cur) => {
        if (cur && t.trees.some((x) => x.id === cur)) return cur;
        return t.trees[0]?.id ?? null;
      });
      return t;
    } catch (e) {
      push("后端连接失败：" + errMsg(e), "err");
      return null;
    }
  }, []);

  const loadAll = useCallback(async () => {
    const [b] = await Promise.all([api.bootstrap(), loadSide()]);
    if (b) setBoot(b);
  }, [loadSide]);

  useEffect(() => {
    loadAll();
  }, [loadAll, refreshKey]);

  // 轮询作业与统计（demo 用轮询，真实项目应走事件流）
  useEffect(() => {
    const t = setInterval(async () => {
      try {
        const [j, b] = await Promise.all([api.jobs(), api.bootstrap()]);
        setJobs(j);
        setBoot((prev: any) => (prev ? { ...prev, stats: b.stats } : b));
        const eventChanged=lastServerSeq.current!==null&&lastServerSeq.current!==b.stats?.last_seq;
        lastServerSeq.current=b.stats?.last_seq??null;
        if (eventChanged || j.counts?.done && jobs?.counts?.done !== j.counts.done) {
          setRefreshKey((k) => k + 1);
        }
        // 有作业在跑的时候未归类里要能看到"正在识别"的脉冲点
        if (j.counts?.running || j.counts?.queued) {
          const l = await api.loose();
          setLoose(l.items);
        }
      } catch {
        /* 轮询失败静默 */
      }
    }, 2000);
    return () => clearInterval(t);
  }, [jobs?.counts?.done]);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
  }, [refreshKey]);

  /* ---------------- 搜索 ---------------- */
  useEffect(() => {
    if (!q.trim()) {
      setHits([]);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const r = await api.search(q);
        setHits(r.hits);
      } catch {
        setHits([]);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [q, refreshKey]);

  /* ---------------- 选中一条知识 ---------------- */
  const openRequest = useRef(0);
  const openNode = useCallback(async (id: string, own = false, beside = false) => {
    const request = ++openRequest.current;
    try {
      const [r,p] = await Promise.all([api.node(id), api.pathOf(id)]);
      if (request !== openRequest.current) return;
      const rootId = p.path[0]?.id;
      if (rootId) setActiveRoot(rootId);
      setQ("");
      if (r.node.isFolder && !own) {
        setNavReveal({id,nonce:Date.now()});
        if (window.innerWidth <= 700) setMobileNavOpen(true);
        return;
      }
      if (beside) notebook.beside(id, own); else setSelected(id, own);
      setMobileNavOpen(false);
    } catch(e) { push(errMsg(e),"err"); }
  }, [setSelected, notebook.beside, push]);

  /* ---------------- 写操作 ---------------- */
  const move = async (id: string, parentId: string | null) => {
    try {
      await api.moveNode(id, parentId);
      push(parentId ? "已挪到新位置" : "已摘出来，单独成一棵树", "ok");
      setRefreshKey((k) => k + 1);
    } catch (e) {
      push(errMsg(e), "err");
    }
  };

  const addChild = async (parentId: string | null, folder = false) => {
    const id = await createNodeInteractive(parentId, push, folder);
    if (!id) return;
    setRefreshKey((k) => k + 1);
    if (folder) setNavReveal({id,nonce:Date.now()}); else openNode(id);
  };

  const createTree = async () => {
    const id = await createNodeInteractive(null, push);
    if (!id) return;
    setRefreshKey((k) => k + 1);
    setActiveRoot(id);
  };

  const createCollection = async (parentId: string | null) => {
    const title = window.prompt(parentId ? "子收藏夹的名字：" : "收藏夹的名字：");
    if (!title || !title.trim()) return;
    try {
      const created = await api.createCollection(title.trim(), parentId);
      setExpandCollectionId(created.id);
      push("已新建收藏夹", "ok");
      setRefreshKey((k) => k + 1);
    } catch (e) {
      push(errMsg(e), "err");
    }
  };

  const addToCollection = async (nodeId: string, collectionId: string, fromCollectionId: string | null = null) => {
    try {
      if (fromCollectionId === collectionId) return;
      await api.transferCollectionItem(nodeId, collectionId, fromCollectionId);
      setExpandCollectionId(collectionId);
      push(fromCollectionId ? "已移动收藏引用" : "已加入收藏夹", "ok");
      setRefreshKey((k) => k + 1);
    } catch (e) {
      push(errMsg(e), "err");
    }
  };

  const moveCollection = async (id: string, parentId: string | null) => {
    try {
      await api.moveCollection(id, parentId);
      setExpandCollectionId(parentId || id);
      setRefreshKey(k => k + 1);
      push("收藏夹位置已更新", "ok");
    } catch (e) { push(errMsg(e), "err"); }
  };

  const removeFromCollection = async (nodeId: string, collectionId: string) => {
    try {
      await api.removeFromCollection(collectionId, nodeId);
      push("已从收藏夹移除", "ok");
      setRefreshKey((k) => k + 1);
    } catch (e) {
      push(errMsg(e), "err");
    }
  };

  function toggleStar(id: string, starArg?: boolean) {
    const star = starArg ?? !starred.has(id);
    // 乐观更新：左树、详情、收藏夹计数立即一致；请求失败回滚
    setStarred((prev) => {
      const n = new Set(prev);
      if (star) n.add(id);
      else n.delete(id);
      return n;
    });
    api
      .setStar(id, star)
      .then(() => {
        push(star ? "已加入收藏" : "已取消收藏", "ok");
        setRefreshKey((k) => k + 1);
      })
      .catch((e) => {
        setStarred((prev) => {
          const n = new Set(prev);
          if (star) n.delete(id);
          else n.add(id);
          return n;
        });
        push(errMsg(e), "err");
      });
  }

  const setColorOf = (id: string, color: string | null) => {
    api
      .setColor(id, color)
      .then(() => setRefreshKey((k) => k + 1))
      .catch((e) => push(errMsg(e), "err"));
  };

  const pickParent = useCallback((current: string | null, cb: (p: Picked) => void) => {
    setPicker({ current, cb });
  }, []);

  /* ---------------- 拖文件进来 → 交给 composer ---------------- */
  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDropping(false);
    // 树节点拖拽走自己的 dataTransfer，这里只处理文件
    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) {
      push("只能接收图片；文字直接粘贴到输入框里", "err");
      return;
    }
    setComposerVisible(true);
    setTimeout(() => composerAdder.current?.(imgs), 0);
  };

  /* ---------------- 快捷键 ---------------- */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(tag);
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.code === "Space" || e.key === " ")) { e.preventDefault(); setComposerVisible(v => !v); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (window.innerWidth <= 700) setMobileNavOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      // ⌘D 收藏当前节点
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d" && selected) {
        e.preventDefault();
        toggleStar(selected, !starred.has(selected));
        return;
      }
      // ⌘J 关掉当前这条
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (selected) setSelected(null);
        return;
      }
      if (typing) return;
      if (e.key === "Escape") {
        if (looseOpen) setLooseOpen(false);
        else setSelected(null);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [selected, looseOpen, toggleStar]);

  // All delete entry points remove every open view after the write succeeds.
  const deleteNote = async (id: string) => {
    await api.updateNode(id, { status: "archived" });
    notebook.forget([id]);
    if (target.id === id) setTarget({ id: null, title: null });
    setRefreshKey(k => k + 1);
  };

  /* ---------------- 右键菜单 ---------------- */
  const contextItems = (id: string): MenuItem[] => {
    const isStar = starred.has(id);
    return [
      {
        label: "颜色",
        children: () => (
          <div className="swatches">
            <button
              className="sw"
              title="恢复上级颜色"
              onClick={() => {
                setColorOf(id, null);
                setMenu(null);
              }}
            >
              ⊘
            </button>
            {palette.map((c) => (
              <button
                key={c.key}
                className="sw"
                style={{ background: c.hex }}
                title={c.zh}
                onClick={() => {
                  setColorOf(id, c.key);
                  setMenu(null);
                }}
              />
            ))}
          </div>
        ),
      },
      { label: isStar ? "取消星标" : "加星标", checked: isStar, onClick: () => toggleStar(id, !isStar) },
      { label: "添加到收藏夹", children: () => <div className="collection-menu">{collections.map(c => <button key={c.id} onClick={() => { addToCollection(id, c.id); setMenu(null); }}>{c.depth > 0 ? "　".repeat(c.depth) + "↳ " : ""}{c.title}</button>)}<button onClick={() => { createCollection(null); setMenu(null); }}>＋ 新建收藏夹</button></div> },
      {
        label: "移动到…",
        onClick: () =>
          pickParent(null, async (p) => {
            try {
              await api.moveNode(id, p ? p.id : null);
              push(p ? `已挂到「${p.title}」下面` : "已摘出", "ok");
              setRefreshKey((k) => k + 1);
            } catch (e) {
              push(errMsg(e), "err");
            }
          }),
      },
      { label: "在另一栏打开笔记", onClick: () => openNode(id,false,true) },
      { label: "新建笔记", onClick: () => addChild(id) },
      { label: "新建子文件夹", onClick: () => addChild(id,true) },
      { label: "重命名", onClick: async () => {
        try { const n = (await api.node(id)).node; const title = window.prompt("新的名字：",n.title); if (title?.trim()) { await api.updateNode(id,{title:title.trim()}); setRefreshKey(k=>k+1); } } catch(e) { push(errMsg(e),"err"); }
      } },
      { label: "导出…", onClick: async () => { try { const n=(await api.node(id)).node; setExportTarget({id,title:n.title}); } catch(e) { push(errMsg(e),"err"); } } },
      {
        label: "删除",
        danger: true,
        onClick: async () => {
          if (!window.confirm("删除这一条？它会从树上消失，但事件日志里还在，可以恢复。")) return;
          try {
            await deleteNote(id);
            push("已删除", "ok");
          } catch (e) {
            push(errMsg(e), "err");
          }
        },
      },
    ];
  };

  const collectionItems = (id: string): MenuItem[] => {
    const c = collections.find((x) => x.id === id);
    if (!c) return [];
    return [
      { label: "新建子收藏夹", onClick: () => createCollection(id) },
      ...(!c.isDefault && c.parentId ? [{ label: "移到最外层", onClick: () => moveCollection(id, null) }] : []),
      ...(c.isDefault
        ? []
        : [
            {
              label: "重命名",
              onClick: async () => {
                const t = window.prompt("新的名字：", c.title);
                if (!t || !t.trim()) return;
                try {
                  await api.renameCollection(id, t.trim());
                  setRefreshKey((k) => k + 1);
                } catch (e) {
                  push(errMsg(e), "err");
                }
              },
            },
            {
              label: "删除收藏夹",
              danger: true,
              onClick: async () => {
                // 文案必须写清：删夹子删的是书架上的位置，不是书
                if (!window.confirm(`删除收藏夹「${c.title}」？\n\n里面的知识不会被删除，只会回到原来的树里。`)) return;
                try {
                  await api.deleteCollection(id);
                  push("已删除收藏夹（知识都还在）", "ok");
                  setRefreshKey((k) => k + 1);
                } catch (e) {
                  push(errMsg(e), "err");
                }
              },
            },
          ]),
    ];
  };

  /* ---------------- 渲染 ---------------- */
  const stats: Stats | undefined = boot?.stats;
  const llm = boot?.llm;

  const looseVisible = loose.filter((l) => l.node.status !== "archived");

  return (
    <ModelsContext.Provider value={{config:models,open:()=>setModelSettings(true)}}>
    <div
      className={"app" + (mobileNavOpen ? " nav-open" : "")}
      onDragEnter={(e) => {
        dragDepth.current++;
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDropping(true);
        }
      }}
      onDragLeave={() => {
        dragDepth.current--;
        if (dragDepth.current <= 0) setDropping(false);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={onDropFiles}
    >
      {/* ---------- 两栏：导航 | 主区 ---------- */}
      <div className="workspace">
        <div className="navcol" style={{ width: nav.width }}>
          <NavPane
            palette={palette}
            onModelSettings={()=>setModelSettings(true)}
            reveal={navReveal}
            onOwnNote={(id,beside) => openNode(id,true,beside)}
            onCreateChild={id => addChild(id)}
            list={trees}
            collections={collections}
            active={activeRoot}
            selected={selected}
            starred={starred}
            refreshToken={refreshKey}
            query={q}
            onQuery={setQ}
            hits={hits}
            onPickHit={(id) => openNode(id)}
            onSelect={(id) => openNode(id)}
            onOpenBeside={id => openNode(id,false,true)}
            onMove={move}
            onStar={toggleStar}
            onContext={(id, x, y) => setMenu({ id, x, y })}
            onCreateTree={createTree}
            onCreateCollection={createCollection}
            onCollectionContext={(id, x, y) => setColMenu({ id, x, y })}
            onAddToCollection={addToCollection}
            onRemoveFromCollection={removeFromCollection}
            onMoveCollection={moveCollection}
            expandCollectionId={expandCollectionId}
            looseCount={looseVisible.length}
            onOpenLoose={(el) => {
              setLooseAnchor(el);
              setLooseOpen(true);
              setMobileNavOpen(false);
            }}
            inputRef={searchRef}
          />
          <Resizer
            width={nav.width}
            min={nav.min}
            max={nav.max}
            dir={1}
            label="导航栏宽度"
            onChange={nav.setWidth}
            onCommit={nav.commit}
            onReset={() => nav.commit(nav.def)}
          />
        </div>

        {mobileNavOpen && compact && <button className="nav-scrim" aria-label="收起目录" onClick={() => setMobileNavOpen(false)} />}
        <div className="stage">
          <div className="mobile-library-bar">
            <button className="nav-toggle ghost sm" aria-label="打开或收起目录" aria-expanded={mobileNavOpen} onClick={() => setMobileNavOpen(v=>!v)}>☰ 目录</button>
            <strong>Tangram</strong>
            <button className="compact-inbox ghost sm" onClick={() => setLooseOpen(v=>!v)}>未归类 {looseVisible.length}</button>
          </div>
          <NotebookWorkspace notebook={notebook} refreshToken={refreshKey} starred={starred} push={push} onDelete={deleteNote}
            onChanged={() => setRefreshKey(k => k + 1)} pickParent={pickParent} onStar={toggleStar} onNavigate={openNode} onExport={(id,title) => setExportTarget({id,title})} />
          <div className={"capture-switchbar" + (composerVisible ? " expanded" : "")}>
            <button className="capture-switch" aria-controls="capture-panel" aria-expanded={composerVisible} onClick={() => setComposerVisible(v => !v)}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 14 1-4 8-8 4 4-8 8-5 1zM11 4l4 4M3 18h14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              <strong>{composerVisible ? "收起录入" : "展开录入"}</strong>
              <span className="capture-switch-caption">{composerVisible ? "文字和图片一起保存" : "添加文字、截图或图片"}</span>
              <span className="capture-switch-key">{shortcut("Shift+Space")}</span>
              <span className="capture-chevron" aria-hidden="true">{composerVisible ? "⌄" : "⌃"}</span>
            </button>
          </div>
          <div className="composer-container" id="capture-panel" hidden={!composerVisible}>
          <Composer
            adderRef={composerAdder}
            onClearTarget={()=>setTarget({id:null,title:null})}
            targetId={target.id}
            targetTitle={target.title}
            onPickTarget={() =>
              pickParent(target.id, (p) => setTarget({ id: p?.id ?? null, title: p?.title ?? null }))
            }
            onDone={() => setRefreshKey((k) => k + 1)}
            push={push}
          />
          </div>
        </div>
      </div>

      {/* ---------- 状态栏 ---------- */}
      <div className="statusbar">
        {stats && (
          <>
            <span>{stats.nodes} 条</span>
            <span>{looseVisible.length} 未归类</span>
            <span>{stats.assets} 张图 · {fmtBytes(stats.bytes)}</span>
          </>
        )}
        <span style={{ flex: 1 }} />
        {jobs && jobs.counts && Object.keys(jobs.counts).length > 0 && (
          <span>
            {Object.entries(jobs.counts)
              .filter(([k]) => k === "queued" || k === "running" || k === "dead")
              .map(([k, v]) => `${k === "dead" ? "失败" : k === "queued" ? "排队" : "处理中"} ${v}`)
              .join(" · ")}
          </span>
        )}
        {llm && (
          <span title={llm.configured ? "已配置模型" : "未配置模型，用本地规则代替"}>
            {llm.configured ? "AI 已配置" : "本地模式"}
          </span>
        )}
        {health?.replay && (
          <span className={health.replay.ok ? "ok" : "bad"} title="数据一致性自检">
            {health.replay.ok ? "数据一致" : `自检异常 ${health.replay.diffs?.length}`}
          </span>
        )}
      </div>

      {dropping && <div className="dropzone">松手就放进输入框 · 图片和文字会成为同一条知识</div>}

      {looseOpen && (
        <LoosePopover
          anchor={looseAnchor}
          leftBoundary={compact ? 0 : nav.width}
          items={looseVisible}
          loading={false}
          dimmed={looseDropping}
          onSelect={(id) => {
            openNode(id);
            setLooseOpen(false);
          }}
          onDelete={async id=>{try{await deleteNote(id);}catch(e){push(errMsg(e),"err");throw e;}}}
          onRestore={async id=>{try{await api.updateNode(id,{status:"inbox"});setRefreshKey(k=>k+1);}catch(e){push(errMsg(e),"err");throw e;}}}
          onClose={() => setLooseOpen(false)}
          onDragStart={() => setLooseDropping(true)}
          onDragEnd={() => setLooseDropping(false)}
        />
      )}

      {menu && <Menu x={menu.x} y={menu.y} items={contextItems(menu.id)} onClose={() => setMenu(null)} />}
      {colMenu && (
        <Menu x={colMenu.x} y={colMenu.y} items={collectionItems(colMenu.id)} onClose={() => setColMenu(null)} />
      )}

      {exportTarget && (
        <ExportDialog
          rootId={exportTarget.id}
          rootTitle={exportTarget.title}
          onClose={() => setExportTarget(null)}
          push={push}
        />
      )}
      {picker && (
        <ParentPicker
          title="放到哪里？"
          current={picker.current}
          onClose={() => setPicker(null)}
          onPick={(p) => {
            const cb = picker.cb;
            setPicker(null);
            cb(p);
          }}
        />
      )}
      {modelSettings && <ModelSettings config={models} onConfig={setModels} onClose={()=>{setModelSettings(false);setRefreshKey(k=>k+1);}}/>}
      {toastNode}
    </div>
    </ModelsContext.Provider>
  );
}
