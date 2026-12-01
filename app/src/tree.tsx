import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errMsg } from "./ui";
import { beginNodeDrag, dragState, finishDrag as resetDrag, isNodeDragActive, snapshotDragTarget } from "./drag";
import { NavIcon } from "./icons";
import { DragHandle } from "./drag-handle";
import { shortcut } from "./platform";
export { dragState } from "./drag";
import type { Collection, GraphNode, PaletteColor, PathSeg, TreeList, TreeNode } from "./api";

/** 文件夹只展开导航；笔记与本节笔记进入阅读工作台。 */

export type PushFn = (m: string, k?: "ok" | "err" | "") => void;

export const LOOSE = "__loose__";

/** 缩进：前 4 层 18px，之后 8px。depth 8 时总缩进 6 + 72 + 32 = 110px。 */
export function indentOf(depth: number) {
  return 6 + Math.min(depth, 4) * 18 + Math.max(0, depth - 4) * 8;
}

/** 层级越深字越淡（字重保持一样，否则滚动时会抖）。 */
export function depthClass(depth: number) {
  if (depth >= 5) return " d3";
  if (depth >= 3) return " d2";
  return depth >= 1 ? " d1" : "";
}

/* =========================================================
   侧栏
   ========================================================= */

export function NavPane({
  list,
  collections,
  palette,
  active,
  selected,
  starred,
  refreshToken,
  query,
  onQuery,
  hits,
  onPickHit,
  onSelect,
  onOpenBeside,
  onMove,
  onStar,
  onContext,
  onCreateTree,
  onCreateCollection,
  onCollectionContext,
  onAddToCollection,
  onRemoveFromCollection,
  onMoveCollection,
  expandCollectionId,
  looseCount,
  onOpenLoose,
  inputRef,
  reveal,
  onOwnNote,
  onCreateChild,
  onModelSettings,
}: {
  onModelSettings?:()=>void;
  reveal?: { id: string; nonce: number } | null;
  onOwnNote: (id: string, beside?: boolean) => void;
  onCreateChild: (parentId: string) => void;
  list: TreeList | null;
  collections: Collection[];
  palette: PaletteColor[];
  active: string | null;
  selected: string | null;
  starred: Set<string>;
  refreshToken: number;
  query: string;
  onQuery: (q: string) => void;
  hits: { node: GraphNode; snippet?: string | null }[];
  onPickHit: (id: string) => void;
  onSelect: (id: string) => void;
  onOpenBeside?: (id: string) => void;
  onMove: (id: string, parentId: string | null) => void;
  onStar: (id: string, star: boolean) => void;
  onContext: (id: string, x: number, y: number) => void;
  onCreateTree: () => void;
  onCreateCollection: (parentId: string | null) => void;
  onCollectionContext: (id: string, x: number, y: number) => void;
  onAddToCollection: (nodeId: string, collectionId: string, fromCollectionId?: string | null) => void;
  onRemoveFromCollection: (nodeId: string, collectionId: string) => void;
  onMoveCollection: (id: string, parentId: string | null) => void;
  expandCollectionId: string | null;
  looseCount: number;
  onOpenLoose: (el: HTMLElement) => void;
  inputRef?: React.RefObject<HTMLInputElement>;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [folderFocus, setFolderFocus] = useState<string | null>(null);
  const [springOpen, setSpringOpen] = useState<Set<string>>(new Set());
  const springRef = useRef(new Set<string>());
  const springHover = useRef<string | null>(null);
  const springPrune = useRef<number | null>(null);
  const isOpen = (id: string) => expanded.has(id) || springOpen.has(id);
  const [cache, setCache] = useState<Map<string, TreeNode[]>>(new Map());
  const [colItems, setColItems] = useState<Map<string, GraphNode[]>>(new Map());
  const [colLoading, setColLoading] = useState<Set<string>>(new Set());
  const [dropId, setDropId] = useState<string | null>(null);
  const [dropZone, setDropZone] = useState<"before" | "into" | "after" | null>(null);
  const [colDropId, setColDropId] = useState<string | null>(null);
  const expandTimer = useRef<number | null>(null);
  const clearTimer = useRef<number | null>(null);
  const expandTarget = useRef<string | null>(null);
  const colGen = useRef(0);
  const treeGen = useRef(0);
  const pendingTrees = useRef(new Map<string, Promise<void>>());
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const [treeError, setTreeError] = useState<string | null>(null);
  const colRequested = useRef<Set<string>>(new Set());

  const colorOf = useCallback(
    (key: string | null | undefined) => (key ? palette.find((c) => c.key === key)?.hex || null : null),
    [palette]
  );

  /** 展开一棵树：拉一次完整节点列表，之后都在内存里 */
  const loadTree = useCallback((rootId: string): Promise<void> => {
    const pending = pendingTrees.current.get(rootId);
    if (pending) return pending;
    const gen = treeGen.current;
    const request = api.tree(rootId).then(v => {
      if (gen === treeGen.current) { setCache(m => new Map(m).set(rootId, v.nodes)); setTreeError(null); }
    }).catch(() => { if (gen === treeGen.current) setTreeError("读取知识树失败，点击文件夹可重试"); })
      .finally(() => { if (pendingTrees.current.get(rootId) === request) pendingTrees.current.delete(rootId); });
    pendingTrees.current.set(rootId, request);
    return request;
  }, []);

  /** 某个节点是否已经在某棵已加载的树里（子节点不需要再发请求） */
  const isNodeLoaded = useCallback(
    (id: string) => {
      for (const arr of cache.values()) if (arr.some((n) => n.id === id)) return true;
      return false;
    },
    [cache]
  );

  const toggle = (id: string) => {
    const willOpen = !isOpen(id);
    springRef.current.delete(id);
    setSpringOpen(new Set(springRef.current));
    setExpanded(s => { const n = new Set(s); if (willOpen) n.add(id); else n.delete(id); return n; });
    if (willOpen && !isNodeLoaded(id)) loadTree(id);
  };
  const springPath = (id: string | null) => {
    const parents = new Map<string, string | null>();
    for (const nodes of cacheRef.current.values()) for (const n of nodes) parents.set(n.id, n.parentId);
    const keep = new Set<string>();
    while (id && !keep.has(id)) { keep.add(id); id = parents.get(id) || null; }
    return keep;
  };
  const trackSpring = (id: string | null) => {
    if (springHover.current === id) return;
    springHover.current = id;
    if (springPrune.current) clearTimeout(springPrune.current);
    springPrune.current = window.setTimeout(() => {
      const keep = springPath(springHover.current);
      springRef.current = new Set([...springRef.current].filter(x => keep.has(x)));
      setSpringOpen(new Set(springRef.current));
    }, 220);
  };

  useEffect(() => { if (active && !cacheRef.current.has(active)) loadTree(active); }, [active, loadTree]);
  useEffect(() => {
    if (!selected) return;
    let current = true;
    api.pathOf(selected).then(r => {
      if (!current) return;
      setExpanded(s => new Set([...s, ...r.path.slice(0, -1).map(p => p.id)]));
      const root = r.path[0]?.id;
      if (root && !cacheRef.current.has(root)) loadTree(root);
    }).catch(() => {});
    return () => { current = false; };
  }, [selected, loadTree]);

  useEffect(() => {
    if (!reveal) return;
    let alive = true;
    api.pathOf(reveal.id).then(async r => {
      if (!alive) return;
      setExpanded(s => new Set([...s, ...r.path.map(p => p.id)]));
      setFolderFocus(reveal.id);
      if (r.path[0]) await loadTree(r.path[0].id);
      if (alive) requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-node-id="' + reveal.id + '"]')?.scrollIntoView({block:"nearest"}));
    }).catch(() => {});
    return () => { alive = false; };
  }, [reveal, loadTree]);

  /* ---- 拖拽自动展开：悬停 300ms 展开。dragover 会连续触发，
     因此同一个目标只允许一个计时器，绝不能在每次 dragover 时重置。 ---- */
  const hoverEnter = (id: string, hasChildren: boolean) => {
    if (!dragState.id || dragState.kind !== "node" || !hasChildren) return;
    if (clearTimer.current) { clearTimeout(clearTimer.current); clearTimer.current = null; }
    trackSpring(id);
    if (isOpen(id)) return;
    if (!isNodeLoaded(id)) loadTree(id);
    if (clearTimer.current) {
      window.clearTimeout(clearTimer.current);
      clearTimer.current = null;
    }
    if (expandTarget.current === id) return;
    if (expandTimer.current) window.clearTimeout(expandTimer.current);
    expandTarget.current = id;
    expandTimer.current = window.setTimeout(() => {
      expandTimer.current = null;
      expandTarget.current = null;
      if (!dragState.id || dragState.kind !== "node") return;
      springRef.current.add(id);
      setSpringOpen(new Set(springRef.current));
      if (!isNodeLoaded(id)) loadTree(id);
    }, 300);
  };

  const hoverLeave = () => {
    trackSpring(null);
    if (expandTimer.current) {
      window.clearTimeout(expandTimer.current);
      expandTimer.current = null;
    }
    expandTarget.current = null;
    if (clearTimer.current) window.clearTimeout(clearTimer.current);
    // 离开 100ms 后才清高亮，避免鼠标在行间抖动导致闪烁
    clearTimer.current = window.setTimeout(() => setDropId(null), 100);
  };

  /** 数据变了（移动/收藏/新建）后，树缓存必须失效，否则拖完还是旧结构 */
  useEffect(() => {
    colGen.current += 1;
    colRequested.current.clear();
    // Keep current rows visible until their replacement arrives.
    setColLoading(new Set());
    treeGen.current += 1;
    pendingTrees.current.clear();
    for (const id of cacheRef.current.keys()) loadTree(id);
  }, [refreshToken, loadTree]);

  const endDragUi = () => {
    if (springPrune.current) clearTimeout(springPrune.current);
    springHover.current = null;
    springRef.current.clear();
    setSpringOpen(new Set());
    if (expandTimer.current) window.clearTimeout(expandTimer.current);
    if (clearTimer.current) window.clearTimeout(clearTimer.current);
    expandTimer.current = null;
    expandTarget.current = null;
    clearTimer.current = null;
    setDropId(null);
    setDropZone(null);
    setColDropId(null);
  };

  const beginDrag = (e: React.DragEvent, id: string, collectionId: string | null = null, folder = false) => {
    beginNodeDrag(e, id, collectionId, folder);
    dragState.id = id;
    dragState.kind = "node";
    e.dataTransfer.setData("text/tangram-node", id);
    e.dataTransfer.effectAllowed = "copyMove";
  };

  const beginColDrag = (e: React.DragEvent, id: string) => {
    dragState.id = id;
    e.stopPropagation();
    dragState.kind = "collection";
    dragState.collectionId = null;
    e.dataTransfer.setData("text/tangram-collection", id);
    e.dataTransfer.effectAllowed = "move";
    document.body.classList.add("dragging");
  };

  const finishDrag = () => {
    resetDrag();
    endDragUi();
  };

  // 从「未归类」拖进来时，dragend 落在源行（气泡）上，树这边收不到；
  // 全局兜底清掉 drop 高亮，否则松手后目标行还会留着蓝框。
  useEffect(() => {
    const reset = () => {
      resetDrag();
      endDragUi();
    };
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
      if (expandTimer.current) clearTimeout(expandTimer.current);
      if (clearTimer.current) clearTimeout(clearTimer.current);
      if (springPrune.current) clearTimeout(springPrune.current);
    };
  }, []);

  const pointerActions = useRef<{ over: (x:number,y:number)=>void; drop: (x:number,y:number,id:string,from:string|null)=>void } | null>(null);
  pointerActions.current = {
    over: (x, y) => {
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-node-id],[data-collection-id]");
      const node = el?.dataset.nodeId;
      if (node && node !== dragState.id) {
        trackSpring(node); setDropId(node); setDropZone("into"); setColDropId(null);
        hoverEnter(node, el?.dataset.folder === "true");
      } else {
        hoverLeave(); setDropId(null); setColDropId(el?.dataset.collectionId || null);
      }
    },
    drop: (x,y,id,from) => {
      if (!isNodeDragActive() && !id) { endDragUi(); return; }
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-node-id],[data-collection-id]");
      if (el?.dataset.nodeId && el.dataset.nodeId !== id) {
        setFolderFocus(snapshotDragTarget(el.dataset.nodeId, from));
        onMove(id, el.dataset.nodeId);
      } else if (el?.dataset.collectionId) {
        setFolderFocus(null);
        onAddToCollection(id, el.dataset.collectionId, from);
      }
      endDragUi();
    }
  };
  useEffect(() => {
    const over = (e: Event) => { const d = (e as CustomEvent).detail; pointerActions.current?.over(d.x,d.y); };
    const drop = (e: Event) => { const d = (e as CustomEvent).detail; pointerActions.current?.drop(d.x,d.y,d.id,d.collectionId); };
    const end = () => endDragUi();
    window.addEventListener("tangram-pointer-over", over);
    window.addEventListener("tangram-pointer-drop", drop);
    window.addEventListener("tangram-pointer-end", end);
    return () => {
      window.removeEventListener("tangram-pointer-over", over);
      window.removeEventListener("tangram-pointer-drop", drop);
      window.removeEventListener("tangram-pointer-end", end);
    };
  }, []);

  /* ---------- 树节点行（可递归） ---------- */
  const nodeRow = (
    n: { id: string; title: string; color?: string | null; starred?: boolean; kind?: string; isFolder?: boolean; hasContent?: boolean },
    depth: number,
    hasChildren: boolean,
    childCount: number,
    extra?: React.ReactNode,
    selfNote = false
  ) => {
    const folder = !selfNote && (depth === 0 || hasChildren || !!n.isFolder);
    const activate = (beside = false) => {
      if (folder) { setFolderFocus(n.id); toggle(n.id); }
      else if (selfNote) onOwnNote(n.id,beside);
      else if (beside && onOpenBeside) onOpenBeside(n.id);
      else onSelect(n.id);
    };
    const isExpanded = isOpen(n.id);
    const c = colorOf(n.color);
    const isDrop = dropId === n.id;
    const isStar = starred.has(n.id);
    return (
      <div
        key={(selfNote ? "own_" : "") + n.id}
        className={
          "treerow navrow" +
          depthClass(depth) +
          (depth === 0 ? " rootrow" : folder ? " chapterrow" : " leafrow") +
          (selected === n.id && !folder ? " sel" : folderFocus === n.id && folder ? " folder-focus" : "") +
          (c ? " tinted" : "") +
          (isDrop ? " drop-" + dropZone : "") +
          (dragState.id === n.id ? " dragging-src" : "")
        }
        style={{ paddingLeft: indentOf(depth), "--indent": indentOf(depth) + "px", "--row-color": c || undefined } as any}
        data-node-id={selfNote ? undefined : n.id}
        data-own-note-id={selfNote ? n.id : undefined}
        data-folder={folder}
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={folder ? isExpanded : undefined}
        aria-selected={!folder && selected === n.id}
        data-depth={depth}
        tabIndex={0}
        aria-label={n.title}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(e.shiftKey); }
          if (e.key === "ArrowRight" && folder && !isExpanded) { e.preventDefault(); toggle(n.id); }
          if (e.key === "ArrowLeft" && folder && isExpanded) { e.preventDefault(); toggle(n.id); }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const rows = Array.from(e.currentTarget.closest(".nav-trees")!.querySelectorAll<HTMLElement>("[role=treeitem]"));
            rows[rows.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
          }
        }}
        draggable
        onDragStart={(e) => beginDrag(e, n.id, null, folder)}
        onDragEnd={finishDrag}
        onDragOver={(e) => {
          if (dragState.kind !== "node" || !dragState.id || dragState.id === n.id) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          const z = "into";
          trackSpring(n.id);
          setDropId(n.id);
          setDropZone(z);
          if (z === "into") hoverEnter(n.id, folder);
          else hoverLeave();
        }}
        onDragLeave={(e) => {
          const to = e.relatedTarget as Node | null;
          if ((to && e.currentTarget.contains(to)) || e.currentTarget.contains(document.elementFromPoint(e.clientX, e.clientY))) return;
          hoverLeave();
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const id = dragState.id || e.dataTransfer.getData("text/tangram-node");
          finishDrag();
          if (!id || id === n.id) return;
          onMove(id, n.id);
        }}
        onClick={e => activate(e.shiftKey)}
        onContextMenu={(e) => {
          e.preventDefault();
          onContext(n.id, e.clientX, e.clientY);
        }}
        title={folder ? (isExpanded ? "点击收起：" : "点击展开：") + n.title : selfNote ? "打开本节笔记" : n.title}
      >
        <NavIcon folder={folder} open={folder && isExpanded} />
        <span className="treerow-title">{n.title || "（无标题）"}</span>
        {childCount > 0 && <span className="treerow-count">{childCount}</span>}
        <button
          className={"star small" + (isStar ? " on" : "")}
          aria-label={isStar ? "取消收藏" : "收藏"}
          title={(isStar ? "取消星标" : "加星标") + " (" + shortcut("D") + ")"}
          onClick={(e) => {
            e.stopPropagation();
            onStar(n.id, !isStar);
          }}
        >
          {isStar ? "★" : "☆"}
        </button>
        {folder && <button className="folder-add ghost xs" aria-label={"在「" + n.title + "」中新建笔记"} title="新建笔记" onClick={e => { e.stopPropagation(); onCreateChild(n.id); }}>＋</button>}
        {extra}
      </div>
    );
  };

  /** 把 cache 里的一棵树按 DFS 序展开成可递归的行 */
  const renderSubtree = (rootId: string, rootDepth = 0): React.ReactNode => {
    const nodes = cache.get(rootId);
    if (!nodes || !nodes.length) return <div className="col-state">正在读取…</div>;
    const kids = new Map<string | null, TreeNode[]>();
    for (const n of nodes) {
      // 只跳过根自己。直接子节点的 parentId === rootId，旧代码把这一整层跳过了，
      // 所以展开一棵树后永远只剩根行。
      if (n.id === rootId) continue;
      const p = n.parentId || null;
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p)!.push(n);
    }
    const walk = (parentId: string, depth: number, inherited: string | null): React.ReactNode[] => {
      const arr = kids.get(parentId) || [];
      const out: React.ReactNode[] = [];
      for (const n of arr) {
        const has = n.childCount > 0 || !!n.isFolder;
        const color = n.color || inherited;
        out.push(nodeRow({ ...n, color }, depth, has, n.childCount));
        if (has && isOpen(n.id)) {
          if (n.hasContent) out.push(nodeRow({...n, title:"本节笔记", color}, depth + 1, false, 0, undefined, true));
          const nested = walk(n.id, depth + 1, color);
          out.push(...nested);
          if (!nested.length && !n.hasContent) out.push(<div className="folder-empty" style={{paddingLeft:indentOf(depth + 1) + 8}} key={"empty_" + n.id}>空文件夹</div>);
        }
      }
      return out;
    };
    const root = nodes.find(n => n.id === rootId);
    const rows = walk(rootId, rootDepth + 1, list?.trees.find(t => t.id === rootId)?.color || null);
    return <>{root?.hasContent && nodeRow({...root, title:"本节笔记"}, rootDepth + 1, false, 0, undefined, true)}{rows}{!rows.length && !root?.hasContent && <div className="folder-empty" style={{paddingLeft:indentOf(rootDepth + 1)+8}}>空文件夹 · 点击 ＋ 添加笔记</div>}</>;
  };

  /* ---------- 收藏夹行（可嵌套） ---------- */
  const collectionRows = useMemo(() => {
    const kids = new Map<string | null, Collection[]>();
    for (const c of collections) {
      const p = c.parentId || null;
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p)!.push(c);
    }
    return kids;
  }, [collections]);

  // 收藏夹默认展开（像 Finder 的侧边栏分组）：嵌套是这次改造的核心，
  // 折起来等于让用户先猜里面有没有东西。所以记的是"被手动折起来的"而不是
  // "被展开的"——默认值即打开，SSR 首帧也一致（不依赖 useEffect）。
  const [collapsedCols, setCollapsedCols] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!expandCollectionId) return;
    setCollapsedCols(s => {
      const next = new Set(s);
      let id: string | null = expandCollectionId;
      while (id) { next.delete(id); id = collections.find(c => c.id === id)?.parentId || null; }
      return next;
    });
  }, [expandCollectionId, collections]);
  const toggleCol = useCallback((id: string) => {
    setCollapsedCols((s) => {
      const n2 = new Set(s);
      if (n2.has(id)) n2.delete(id);
      else n2.add(id);
      return n2;
    });
  }, []);

  /** 收藏夹的内容是「引用」：打开文件夹时才取，星标/移动后由 refreshToken 清缓存重取 */
  const loadCollection = useCallback(async (id: string) => {
    const gen = colGen.current;
    setColLoading((s) => new Set(s).add(id));
    try {
      const v = await api.collection(id);
      if (gen !== colGen.current) return;
      setColItems((m) => new Map(m).set(id, v.items));
    } catch {
      if (gen === colGen.current) setColItems((m) => new Map(m).set(id, []));
    } finally {
      if (gen === colGen.current) {
        setColLoading((s) => {
          const n = new Set(s);
          n.delete(id);
          return n;
        });
      }
    }
  }, []);

  useEffect(() => {
    for (const c of collections) {
      if (collapsedCols.has(c.id)) continue;
      if (colRequested.current.has(c.id)) continue;
      colRequested.current.add(c.id);
      loadCollection(c.id);
    }
  }, [collections, collapsedCols, colItems, loadCollection, refreshToken]);

  const favoriteItem = (n: GraphNode, depth: number, c: Collection) => {
    const on = starred.has(n.id);
    return (
      <div
        key={`item_${c.id}_${n.id}`}
        className={"treerow itemrow" + (selected === n.id ? " sel" : "")}
        data-favorite-id={n.id}
        draggable
        onDragStart={e => beginDrag(e, n.id, c.id, !!n.isFolder)}
        onDragEnd={finishDrag}
        style={{ paddingLeft: indentOf(depth), "--indent": indentOf(depth) + "px" } as any}
        onClick={e => e.shiftKey && onOpenBeside ? onOpenBeside(n.id) : onSelect(n.id)}
        title={n.title}
      >
        <DragHandle id={n.id} title={n.title} collectionId={c.id} folder={n.isFolder} />
        <NavIcon folder={n.isFolder} />
        <span className="treerow-title">{n.title || "（无标题）"}</span>
        {c.isDefault ? (
          <button
            className={"star small" + (on ? " on" : "")}
            aria-label="取消收藏"
            title="取消收藏"
            onClick={(e) => {
              e.stopPropagation();
              onStar(n.id, false);
            }}
          >
            ★
          </button>
        ) : (
          <button
            className="item-remove"
            aria-label="从收藏夹移除"
            title="从收藏夹移除（不删除原知识）"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveFromCollection(n.id, c.id);
            }}
          >
            ×
          </button>
        )}
      </div>
    );
  };

  const collectionRow = (c: Collection, depth: number) => {
    const kids = collectionRows.get(c.id) || [];
    const items = colItems.get(c.id) || [];
    const has = true;
    const open = !collapsedCols.has(c.id);
    const isDrop = colDropId === c.id;
    return (
      <React.Fragment key={c.id}>
        <div
          data-collection-id={c.id}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={c.title}
          onKeyDown={e => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleCol(c.id); } }}
          className={"treerow colrow" + depthClass(depth) + (isDrop ? " drop-into" : "")}
          style={{ paddingLeft: indentOf(depth), "--indent": indentOf(depth) + "px" } as any}
          draggable={!c.isDefault}
          onDragStart={(e) => !c.isDefault && beginColDrag(e, c.id)}
          onDragEnd={finishDrag}
          onDragOver={(e) => {
            // 拖节点进来 = 收进这个夹子；拖夹子进来 = 改嵌套
            if (!dragState.id || dragState.id === c.id) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = dragState.kind === "node" && !dragState.collectionId ? "copy" : "move";
            setColDropId(c.id);
            if (collapsedCols.has(c.id) && expandTarget.current !== c.id) {
              if (expandTimer.current) clearTimeout(expandTimer.current);
              expandTarget.current = c.id;
              expandTimer.current = window.setTimeout(() => {
                setCollapsedCols(s => { const next = new Set(s); next.delete(c.id); return next; });
                expandTarget.current = null;
              }, 300);
            }
          }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node) && !e.currentTarget.contains(document.elementFromPoint(e.clientX, e.clientY))) { hoverLeave(); setColDropId(null); } }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const kind = dragState.kind;
            const from = dragState.collectionId;
            setCollapsedCols(s => { const next = new Set(s); next.delete(c.id); return next; });
            const id = dragState.id || e.dataTransfer.getData("text/tangram-node");
            finishDrag();
            if (!id) return;
            if (kind === "collection") {
              if (id !== c.id) onMoveCollection(id, c.id);
            } else {
              onAddToCollection(id, c.id, from);
            }
          }}
          onClick={() => {
            if (has) toggleCol(c.id);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            onCollectionContext(c.id, e.clientX, e.clientY);
          }}
          title={c.isDefault ? "收藏（星标自动进这里）" : `${c.title} · ${c.itemCount} 条 · 可嵌套`}
        >
          <NavIcon folder open={open} />
          <span className="treerow-title">{c.title}</span>
          {c.itemCount > 0 && <span className="treerow-count">{c.itemCount}</span>}
          <button className="collection-add ghost xs" title={"在「" + c.title + "」中新建子收藏夹"} aria-label={"在「" + c.title + "」中新建子收藏夹"} onClick={e => { e.stopPropagation(); onCreateCollection(c.id); }}>＋</button>
        </div>
        {open && (
          <>
            {kids.map((k) => collectionRow(k, depth + 1))}
            {colLoading.has(c.id) && <div className="col-state">读取收藏夹…</div>}
            {items.map((n) => favoriteItem(n, depth + 1, c))}
            {!colLoading.has(c.id) && colItems.has(c.id) && items.length === 0 && kids.length === 0 && (
              <div className="col-state">空收藏夹 · 把知识拖进来</div>
            )}
          </>
        )}
      </React.Fragment>
    );
  };

  const trees = list?.trees ?? [];
  const topCollections = collectionRows.get(null) || [];

  return (
    <div className="nav">
      <div className="sidebar-brand"><span className="brand-mark" aria-hidden="true">T</span><strong>Tangram</strong><button className="sidebar-settings ghost xs" title="AI 模型与 API" aria-label="AI 模型与 API" onClick={onModelSettings}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 2h4l.6 2 1.8 1 2-.4 2 3.5-1.4 1.5v2l1.4 1.5-2 3.5-2-.4-1.8 1-.6 2H8l-.6-2-1.8-1-2 .4-2-3.5L3 11V9L1.6 7.5l2-3.5 2 .4 1.8-1L8 2z" transform="translate(1 0) scale(.9)" fill="none" stroke="currentColor" strokeWidth="1.4"/><circle cx="10" cy="10" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.4"/></svg></button></div>
      <div className="nav-search">
        <span className="icon">⌕</span>
        <input
          id="nav-search-input"
          ref={inputRef}
          placeholder={"搜索知识（" + shortcut("K") + "）"}
          value={query}
          onChange={(e) => onQuery(e.target.value)}
        />
        {query && (
          <button className="x" onClick={() => onQuery("")} title="清空">
            ✕
          </button>
        )}
      </div>

      {query ? (
        <div className="nav-hits">
          {hits.length === 0 ? (
            <div className="hint" style={{ padding: "8px 12px" }}>
              没有找到。试试单个汉字或英文关键词。
            </div>
          ) : (
            hits.map((h) => (
              <div key={h.node.id} className="navhit" onClick={() => onPickHit(h.node.id)}>
                <div className="t">{h.node.title}</div>
                {h.node.isFolder ? <div className="s">文件夹 · 在知识树中定位</div> : h.snippet ? <div className="s" dangerouslySetInnerHTML={{ __html: h.snippet }} /> : null}
              </div>
            ))
          )}
        </div>
      ) : (
        <>
          {/* ---------- 知识树（树只长在这里） ---------- */}
          <div className="nav-sec grow">
            <div className="nav-sec-head">
              知识树
              <button className="ghost xs" onClick={onCreateTree} title="新建一棵领域树">
                ＋
              </button>
            </div>
            <div className="nav-trees" role="tree" aria-label="知识树">
              {trees.length === 0 && (
                <div className="hint" style={{ padding: "8px 12px" }}>
                  还没有树。在下面输入框里丢点东西进来，或者点上面的「＋」。
                </div>
              )}
              {treeError && <div className="col-state" role="alert">{treeError}</div>}
              {trees.map(t => <div className="tree-domain" key={t.id}>
                {nodeRow(t, 0, true, t.childCount)}
                {isOpen(t.id) && renderSubtree(t.id)}
              </div>)}
            </div>
          </div>

          {/* ---------- 收藏夹（文件系统式，可嵌套） ---------- */}
          <div className="nav-sec favorites">
            <div className="nav-sec-head" onDragOver={e => { if (dragState.kind === "collection") { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } }} onDrop={e => { if (dragState.kind !== "collection" || !dragState.id) return; e.preventDefault(); e.stopPropagation(); const id = dragState.id; finishDrag(); onMoveCollection(id, null); }}>
              收藏夹
              <button className="ghost xs" onClick={() => onCreateCollection(null)} title="新建收藏夹">
                ＋
              </button>
            </div>
            <div className="nav-cols">
              {topCollections.length === 0 ? (
                <div className="hint" style={{ padding: "6px 12px 10px" }}>
                  还没有收藏夹
                </div>
              ) : (
                topCollections.map((c) => collectionRow(c, 0))
              )}
            </div>
          </div>

          {/* ---------- 底部：未归类圆钮 ---------- */}
          <div className="nav-foot">
            <button
              className="loose-fab"
              onClick={(e) => onOpenLoose(e.currentTarget)}
              title="未归类（点开看全部）"
            >
              <span className="loose-fab-icon">◇</span>
              {looseCount > 0 && <span className="badge">{looseCount > 99 ? "99+" : looseCount}</span>}
            </button>
            <span className="nav-foot-label">未归类</span>
          </div>
        </>
      )}
    </div>
  );
}

/* ---------------- 新建节点的交互壳 ---------------- */
export function describeError(e: unknown): string {
  return errMsg(e);
}

export async function createNodeInteractive(parentId: string | null, push: PushFn, folder = !parentId): Promise<string | null> {
  const title = window.prompt(folder ? (parentId ? "子文件夹的名字：" : "知识树的名字：") : "笔记标题：");
  if (!title || !title.trim()) return null;
  try {
    const r = await api.createNode({
      title: title.trim(),
      isFolder: folder,
      level: parentId ? 0 : 2,
      status: "active",
      parentId: parentId ?? undefined,
    });
    push("已创建", "ok");
    return r.id;
  } catch (e) {
    push(describeError(e), "err");
    return null;
  }
}
