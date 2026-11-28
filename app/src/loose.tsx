import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { InboxItemData } from "./api";
import { DragHandle } from "./drag-handle";
import { beginNodeDrag, finishDrag } from "./drag";

/** Movable inbox next to navigation, with native/pointer dragging and reversible archive. */

const WIDTH = 380;
const GAP = 12;

export function LoosePopover({
  anchor,
  leftBoundary,
  items,
  loading,
  dimmed = false,
  onSelect,
  onDelete,
  onRestore,
  onClose,
  onDragStart,
  onDragEnd,
}: {
  anchor: HTMLElement | null;
  /** 左栏右边缘的 x 坐标；气泡永远落在它右侧 */
  leftBoundary: number;
  items: InboxItemData[];
  loading: boolean;
  /** 正在拖里面的条目：整体淡出并让出指针，但**不关** */
  dimmed?: boolean;
  onDelete?: (id:string) => Promise<void>;
  onRestore?: (id:string) => Promise<void>;
  onSelect: (id: string) => void;
  onClose: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [deleted,setDeleted] = useState<{id:string;title:string}|null>(null);
  const [deleting,setDeleting] = useState<string|null>(null);
  const [pos, setPos] = useState({ left: leftBoundary + GAP, width: WIDTH, top: 100 });
  const positioned = useRef(false);

  useLayoutEffect(() => {
    const place = () => {
      const available = Math.max(280, window.innerWidth - leftBoundary - GAP * 2);
      setPos(cur => {
        let saved = cur;
        if (!positioned.current) {
          try { saved = JSON.parse(localStorage.getItem("tangram.inbox.position") || "null") || cur; } catch {}
          positioned.current = true;
        }
        const width = Math.max(280, Math.min(Number(saved.width) || WIDTH, available, 560));
        return { width, left: Math.max(leftBoundary + GAP, Math.min(Number(saved.left) || leftBoundary + GAP, window.innerWidth - width - GAP)), top: Math.max(64, Math.min(Number(saved.top) || 100, window.innerHeight - 260)) };
      });
    };
    place();
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
    };
  }, [anchor, leftBoundary]);

  // Explicit close keeps navigation and drag sources available.
  useEffect(() => {
    // Stay open while interacting with the tree, tabs or composer.
    // Closing is explicit, so a drag source is never removed by an outside press.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {

      document.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose]);

  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const observer = new ResizeObserver(() => {
      const r = box.getBoundingClientRect();
      try { localStorage.setItem("tangram.inbox.position", JSON.stringify({ left: r.left, top: r.top, width: r.width })); } catch {}
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={"loosepop" + (dimmed ? " dimmed" : "")}
      style={{ left: pos.left, width: pos.width, top: pos.top, bottom: "auto", maxHeight: "min(620px, calc(100vh - " + pos.top + "px - 40px))" }}
      role="dialog"
      aria-label="未归类"
    >
      <div className="loosepop-head" title="拖动这里调整面板位置" onPointerDown={e => {
        if ((e.target as HTMLElement).closest("button")) return;
        e.preventDefault();
        const head = e.currentTarget, box = ref.current!.getBoundingClientRect();
        const startX = e.clientX, startY = e.clientY;
        let next = { left: box.left, top: box.top, width: box.width };
        head.setPointerCapture(e.pointerId);
        const move = (ev: PointerEvent) => {
          next = { width: box.width, left: Math.max(leftBoundary + GAP, Math.min(window.innerWidth - box.width - GAP, box.left + ev.clientX - startX)), top: Math.max(64, Math.min(window.innerHeight - 230, box.top + ev.clientY - startY)) };
          setPos(next);
        };
        const end = () => {
          head.removeEventListener("pointermove", move); head.removeEventListener("pointerup", end); head.removeEventListener("pointercancel", end);
          try { localStorage.setItem("tangram.inbox.position", JSON.stringify(next)); } catch {}
        };
        head.addEventListener("pointermove", move); head.addEventListener("pointerup", end); head.addEventListener("pointercancel", end);
      }}>
        <span className="panel-grip" aria-hidden="true">⠿</span>
        <span className="t">未归类</span>
        <span className="n">{items.length}</span>

        <div style={{ flex: 1 }} />
        <button className="ghost xs" onClick={onClose} title="关闭 (Esc)" aria-label="关闭">
          ✕
        </button>
      </div>

      <div className="loosepop-body">
        {loading && (
          <div className="hint" style={{ padding: "18px 14px" }}>
            正在读…
          </div>
        )}
        {!loading && items.length === 0 && (
          <div className="loosepop-empty">
            <div className="big">◇</div>
            <div>没有未归类的内容</div>
            <div className="hint">在下面的输入框里丢点东西进来，agent 会给它找个位置</div>
          </div>
        )}
        {!loading &&
          items.map((it) => {
            const img = it.assets?.find((a) => a.role === "primary") || it.assets?.[0];
            const preview = (it.node.raw_text || it.node.body_md || "").replace(/\s+/g, " ").slice(0, 72);
            return (
              <div
                key={it.node.id}
                className="looserow"
                data-inbox-id={it.node.id}
                draggable
                onDragStart={(e) => {
                  beginNodeDrag(e, it.node.id);
                  requestAnimationFrame(onDragStart);
                }}
                onDragEnd={() => { finishDrag(); onDragEnd(); }}
                onClick={e => { if (!(e.target as HTMLElement).closest("button")) onSelect(it.node.id); }}
                title={it.node.title}
              >
                <DragHandle id={it.node.id} title={it.node.title} />
                {img ? (
                  <img draggable={false} className="looserow-img" src={img.url} alt="" />
                ) : (
                  <span className="looserow-txt">{it.node.kind === "question" ? "?" : "T"}</span>
                )}
                <span className="looserow-main">
                  <span className="looserow-title">
                    {it.node.title || "（无标题）"}
                    {it.processing && <span className="pulse" title="正在处理" />}
                  </span>
                  <span className="looserow-sub">{preview || "（还没有内容）"}</span>
                </span>
                {onDelete && <button className="inbox-delete ghost xs" aria-label={"删除未归类："+it.node.title} title="删除，可撤销" disabled={deleting===it.node.id} draggable={false} onPointerDown={e=>e.stopPropagation()} onClick={async e=>{e.stopPropagation();setDeleting(it.node.id);try{await onDelete(it.node.id);setDeleted({id:it.node.id,title:it.node.title});}catch{}finally{setDeleting(null);}}}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 5h12M8 3h4M6 5l.5 12h7L14 5M9 8v6M11 8v6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg></button>}
                {it.suggestion?.parentTitle && (
                  <span className="looserow-sug" title={it.suggestion.reason || ""}>
                    → {it.suggestion.parentTitle}
                  </span>
                )}
              </div>
            );
          })}
      </div>

      <div className="loosepop-foot">
        {deleted && onRestore ? <span role="status">已删除「{deleted.title}」<button className="link" onClick={async()=>{try{await onRestore(deleted.id);setDeleted(null);}catch{}}}>撤销删除</button></span> : <span><span className="loosepop-grip">⠿</span> 拖动 ⠿ 归类 · 拖动顶栏移动面板</span>}
      </div>
    </div>
  );
}
