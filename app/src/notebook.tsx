import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { DetailPanel } from "./panels";
import { startPointerDrag } from "./drag-handle";
import { dragState, finishDrag } from "./drag";
import { NavIcon } from "./icons";

type Side = "left" | "right";
type Layout = { left: string[]; right: string[]; leftId: string | null; rightId: string | null; split: boolean; focused: Side; ratio: number; documentIds: string[] };
const empty: Layout = { left: [], right: [], leftId: null, rightId: null, split: false, focused: "left", ratio: 50, documentIds: [] };
const KEY = "tangram.workspace.v2";
function restore(): Layout {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!value) return empty;
    const ids = (x: unknown) => Array.isArray(x) ? [...new Set(x.filter(v => typeof v === "string"))].slice(0, 64) : [];
    const left = ids(value.left), right = ids(value.right);
    return { left, right, documentIds: ids(value.documentIds), leftId: left.includes(value.leftId) ? value.leftId : left[0] || null, rightId: right.includes(value.rightId) ? value.rightId : right[0] || null, split: !!value.split, focused: value.split && value.focused === "right" ? "right" : "left", ratio: Math.max(30, Math.min(70, Number(value.ratio) || 50)) };
  } catch { return empty; }
}
export function useNotebookWorkspace() {
  const [layout, setLayout] = useState<Layout>(restore);
  useEffect(() => { try { localStorage.setItem(KEY, JSON.stringify(layout)); } catch {} }, [layout]);
  const focus = useCallback((side: Side) => setLayout(s => s.focused === side ? s : { ...s, focused: side }), []);
  const close = useCallback((id: string, side: Side) => setLayout(s => {
    const ids = s[side].filter(x => x !== id), active = side === "left" ? "leftId" : "rightId";
    const index = s[side].indexOf(id);
    if (s.split && ids.length === 0) {
      const other = side === "left" ? s.right : s.left;
      return { ...s, left: other, right: [], leftId: side === "left" ? s.rightId : s.leftId, rightId: null, split: false, focused: "left" };
    }
    return { ...s, [side]: ids, [active]: s[active] === id ? ids[Math.max(0, index - 1)] || null : s[active] };
  }), []);
  const select = useCallback((id: string | null, own = false) => setLayout(s => {
    const side = s.split ? s.focused : "left", active = side === "left" ? "leftId" : "rightId";
    if (!id) {
      const ids = s[side].filter(x => x !== s[active]);
      return { ...s, [side]: ids, [active]: ids[ids.length - 1] || null };
    }
    return { ...s, documentIds: [...new Set([...s.documentIds, id])], [side]: s[side].includes(id) ? s[side] : [...s[side], id], [active]: id };
  }), []);
  const beside = useCallback((id: string, own = false) => setLayout(s => {
    const target = s.split && s.focused === "right" ? "left" : "right";
    return { ...s, documentIds: [...new Set([...s.documentIds, id])], split: true, focused: target, [target]: s[target].includes(id) ? s[target] : [...s[target], id], [target === "left" ? "leftId" : "rightId"]: id };
  }), []);
  const split = useCallback((value: boolean) => setLayout(s => value
    ? { ...s, split: true, focused: s.rightId ? s.focused : "right" }
    : { ...s, split: false, focused: "left", left: [...new Set([...s.left, ...s.right])], leftId: s.focused === "right" && s.rightId ? s.rightId : s.leftId, right: [], rightId: null }), []);
  const place = useCallback((id: string, to: Side, from: Side | null = null) => setLayout(s => {
    let left = [...s.left], right = [...s.right];
    let leftId = s.leftId, rightId = s.rightId;
    const soleSplit = !s.split && from === "left" && to === "right" && s.left.length === 1;
    if (from && from !== to && !soleSplit) {
      if (from === "left") { left = left.filter(x => x !== id); if (leftId === id) leftId = left[left.length-1] || null; }
      else { right = right.filter(x => x !== id); if (rightId === id) rightId = right[right.length-1] || null; }
    }
    if (to === "left") { if (!left.includes(id)) left.push(id); leftId = id; }
    else { if (!right.includes(id)) right.push(id); rightId = id; }
    if (from && from !== to && !soleSplit && (left.length === 0 || right.length === 0)) {
      return { ...s, left: [...new Set([...left, ...right])], leftId: id, right: [], rightId: null, split: false, focused: "left" };
    }
    return { ...s, documentIds: [...new Set([...s.documentIds, id])], left, right, leftId, rightId, split: s.split || to === "right", focused: to };
  }), []);
  const forget = useCallback((ids: string[]) => setLayout(s => {
    const left = s.left.filter(id => !ids.includes(id)), right = s.right.filter(id => !ids.includes(id));
    const documentIds = s.documentIds.filter(id => !ids.includes(id));
    const leftId = left.includes(s.leftId || "") ? s.leftId : left[0] || null;
    const rightId = right.includes(s.rightId || "") ? s.rightId : right[0] || null;
    if (s.split && (!left.length || !right.length)) return {...s, documentIds, left:[...new Set([...left,...right])], right:[], leftId:leftId || rightId, rightId:null, split:false, focused:"left"};
    return {...s,documentIds,left,right,leftId,rightId};
  }), []);
  const ratio = useCallback((value: number) => setLayout(s => ({ ...s, ratio: Math.max(30, Math.min(70, value)) })), []);
  return { layout, selected: layout.split && layout.focused === "right" ? layout.rightId : layout.leftId, select, close, beside, split, focus, ratio, place, forget };
}

export function NotebookWorkspace({ notebook, refreshToken, starred, push, onChanged, onDelete, pickParent, onStar, onNavigate, onExport }: {
  notebook: ReturnType<typeof useNotebookWorkspace>; refreshToken: number; starred: Set<string>;
  push: (m: string, kind?: "ok" | "err" | "") => void; onChanged: () => void; onDelete: (id: string) => Promise<void>;
  pickParent: (current: string | null, cb: (p: { id: string; title: string } | null) => void) => void;
  onStar: (id: string, star: boolean) => void; onNavigate: (id: string) => void; onExport: (id: string, title: string) => void;
}) {
  const { layout } = notebook;
  const [tabs, setTabs] = useState<Record<string, {title: string; unclassified: boolean}>>({});
  const container = useRef<HTMLDivElement>(null);
  const [dropSide, setDropSide] = useState<Side | null>(null);
  const targetAt = (x: number, y: number): Side | null => {
    const r = container.current?.getBoundingClientRect();
    if (!r || x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
    // The narrow navigation drawer overlays the editor; a tree drop must only classify.
    if (!container.current?.contains(document.elementFromPoint(x,y))) return null;
    const narrow = window.innerWidth <= 900;
    if (!layout.split) return (narrow ? y > r.top + r.height * .62 : x > r.left + r.width * .62) ? "right" : "left";
    return (narrow ? y > r.top + r.height * layout.ratio/100 : x > r.left + r.width * layout.ratio/100) ? "right" : "left";
  };
  const openDroppedNote = async (id: string, to: Side, from: Side | null) => {
    if (dragState.folder) { push("请展开文件夹，选择其中的笔记"); return; }
    try {
      const n = (await api.node(id)).node;
      if (n.isFolder && !layout.documentIds.includes(id)) { push("请展开文件夹，选择其中的笔记"); return; }
      notebook.place(id,to,from);
    } catch { push("无法打开这篇笔记", "err"); }
  };
  const pointerActions = useRef<{over:(x:number,y:number)=>void;drop:(x:number,y:number,id:string,from:Side|null)=>void} | null>(null);
  pointerActions.current = {
    over: (x,y) => setDropSide(dragState.kind === "node" && !dragState.folder ? targetAt(x,y) : null),
    drop: (x,y,id,from) => { const to = targetAt(x,y); if (to && dragState.kind === "node") openDroppedNote(id,to,from); setDropSide(null); }
  };
  useEffect(() => {
    const over = (e: Event) => { const d = (e as CustomEvent).detail; pointerActions.current?.over(d.x,d.y); };
    const drop = (e: Event) => { const d = (e as CustomEvent).detail; pointerActions.current?.drop(d.x,d.y,d.id,d.tabSide || null); };
    const reset = () => setDropSide(null);
    window.addEventListener("tangram-pointer-over",over); window.addEventListener("tangram-pointer-drop",drop); window.addEventListener("tangram-pointer-end",reset);
    window.addEventListener("dragend",reset); window.addEventListener("drop",reset);
    return () => { window.removeEventListener("tangram-pointer-over",over); window.removeEventListener("tangram-pointer-drop",drop); window.removeEventListener("tangram-pointer-end",reset); window.removeEventListener("dragend",reset); window.removeEventListener("drop",reset); };
  }, []);
  const idsKey = [...new Set([...layout.left, ...layout.right])].join(",");
  useEffect(() => {
    let current = true;
    Promise.all(idsKey.split(",").filter(Boolean).map(async id => {
      try {
        const {node: n, edges} = await api.node(id);
        if (current && (n.status === "archived" || (n.isFolder && !layout.documentIds.includes(id)))) notebook.forget([id]);
        // Match the inbox: standalone notes without active tree edges, excluding folders and domain roots.
        const unclassified = n.status !== "archived" && !n.isFolder && !(n.level === 2 && n.status === "active")
          && !edges.some(e => e.rel === "part_of" && e.status === "active");
        return [id, {title: n.title, unclassified}] as const;
      } catch { return [id, {title: "无法读取的笔记", unclassified: false}] as const; }
    })).then(entries => { if (current) setTabs(Object.fromEntries(entries)); });
    return () => { current = false; };
  }, [idsKey, refreshToken, layout.documentIds.join(",")]);
  const pane = (side: Side) => {
    const activeId = side === "left" ? layout.leftId : layout.rightId;
    return <section className={"note-pane" + (layout.focused === side ? " focused" : "")} data-pane={side}
      onPointerDown={() => notebook.focus(side)} onFocusCapture={() => notebook.focus(side)}
      aria-label={side === "left" ? "主阅读栏" : "对照阅读栏"}>
      <div className="note-tabs" role="tablist" onKeyDown={e => {
        if (!(e.target as HTMLElement).matches("[role=tab]")) return;
        if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
        e.preventDefault();
        const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]"));
        const index = tabs.indexOf(e.target as HTMLButtonElement);
        const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (index + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
        tabs[next]?.focus(); tabs[next]?.click();
      }} aria-label={side === "left" ? "主栏笔记" : "对照栏笔记"}>

        {layout[side].map(id => <div className={"note-tab" + (id === activeId ? " active" : "") + (tabs[id]?.unclassified ? " unclassified" : "")} key={id}>
          <button role="tab" tabIndex={id === activeId ? 0 : -1} aria-selected={id === activeId} id={side + "-tab-" + id} aria-controls={side + "-panel-" + id}
            draggable={false} onDragStart={e => e.preventDefault()} onPointerDown={e => startPointerDrag(e, id, tabs[id]?.title || "知识笔记", null, side)}
            onClick={() => { notebook.focus(side); notebook.select(id); }} title={(tabs[id]?.title || "知识笔记") + (tabs[id]?.unclassified ? " · 未归类，拖动标签页到知识树中归类" : "")}><NavIcon /><span>{tabs[id]?.title || "知识笔记"}</span></button>
          <button className="tab-close" aria-label={"关闭标签：" + (tabs[id]?.title || "知识笔记")} onClick={() => notebook.close(id, side)}>×</button>
        </div>)}
        {layout.split && side === "right" && <button className="merge-editors ghost sm" aria-label="合并为单栏" title="合并为单栏" onClick={() => notebook.split(false)}>⇤</button>}
      </div>
      <div className="pane-documents">
        {layout[side].map(id => <div key={id} className="note-document" role="tabpanel" id={side + "-panel-" + id} aria-labelledby={side + "-tab-" + id} hidden={id !== activeId}>
          <DetailPanel id={id} refreshToken={refreshToken} onClose={() => notebook.close(id, side)} onChanged={onChanged} onDelete={onDelete}
            push={push} pickParent={pickParent} starred={starred.has(id)} onStar={onStar} onNavigate={onNavigate} onOpenBeside={id => notebook.beside(id,true)} onExport={onExport} />
        </div>)}
        {!activeId && <div className="pane-empty">
          <div className="empty-symbol"><NavIcon /></div>
          <h2>{side === "right" ? "选择第二篇，一起复习" : "从一条知识开始"}</h2>
          <p>{side === "right" ? "点击左侧任意笔记，即可在这里打开。两栏可以独立滚动。" : "从知识树或收藏夹打开笔记；也可以先把材料存进未归类。"}</p>
          <span className="empty-footnote">也可以把上方标签拖到阅读区右侧</span>
        </div>}
      </div>
    </section>;
  };
  return <div ref={container} className={"notebook-workspace" + (layout.split ? " split" : "")} style={{ "--split-ratio": layout.ratio + "%" } as React.CSSProperties}
    onDragOver={e => {
      if (dragState.kind !== "node" || dragState.folder) return;
      e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "copy";
      setDropSide(targetAt(e.clientX,e.clientY));
    }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropSide(null); }}
    onDrop={e => {
      if (dragState.kind !== "node") return;
      e.preventDefault(); e.stopPropagation();
      const to = targetAt(e.clientX,e.clientY), id = dragState.id || e.dataTransfer.getData("text/tangram-node");
      if (to && id) openDroppedNote(id,to,dragState.tabSide);
      finishDrag(); setDropSide(null);
    }}>
    {dropSide && <div className={"editor-drop-preview " + dropSide + (layout.split ? " existing" : "")} aria-live="polite"><span>{dropSide === "right" && !layout.split ? "松开，在此分栏" : "松开，在此打开"}</span></div>}
    {pane("left")}
    {layout.split && <><div className="notebook-divider" role="separator" aria-label="两篇笔记的分栏比例" aria-orientation="vertical" tabIndex={0} aria-valuemin={30} aria-valuemax={70} aria-valuenow={Math.round(layout.ratio)}
      onPointerDown={e => {
        e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
        const el = e.currentTarget;
        document.body.classList.add("resizing");
        const move = (ev: PointerEvent) => { const r = container.current?.getBoundingClientRect(); if (r) notebook.ratio(window.innerWidth <= 900 ? (ev.clientY - r.top) / r.height * 100 : (ev.clientX - r.left) / r.width * 100); };
        const end = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", end); el.removeEventListener("pointercancel", end); document.body.classList.remove("resizing"); };
        el.addEventListener("pointermove", move); el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
      }}
      onDoubleClick={() => notebook.ratio(50)}
      onKeyDown={e => { if (["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key)) { e.preventDefault(); notebook.ratio(layout.ratio + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 2 : -2)); } }}><span /></div>{pane("right")}</>}
  </div>;
}
