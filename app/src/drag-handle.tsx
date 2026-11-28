import React from "react";
import { dragState, finishDrag } from "./drag";

export function startPointerDrag(e: React.PointerEvent<HTMLElement>, id: string, title: string, collectionId: string | null = null, tabSide: "left" | "right" | null = null, folder = false) {
      if (e.button !== 0) return;
      if (!tabSide) { e.preventDefault(); e.stopPropagation(); }
      const x = e.clientX, y = e.clientY, el = e.currentTarget;
      el.setPointerCapture(e.pointerId);
      let started = false;
      let ended = false;
      let ghost: HTMLDivElement | null = null;
      const move = (ev: PointerEvent) => {
        if (ended) return;
        if (!started && Math.hypot(ev.clientX - x, ev.clientY - y) < 5) return;
        if (!started) {
          started = true;
          dragState.id = id; dragState.kind = "node"; dragState.collectionId = collectionId; dragState.tabSide = tabSide; dragState.folder = folder;
          document.body.classList.add("dragging");
          window.dispatchEvent(new Event(tabSide ? "tangram-editor-drag-start" : "tangram-drag-start"));
          ghost = document.createElement("div"); ghost.className = "pointer-drag-ghost"; ghost.textContent = title;
          document.body.append(ghost);
        }
        if (ghost) { ghost.style.left = ev.clientX + 14 + "px"; ghost.style.top = ev.clientY + 12 + "px"; }
        window.dispatchEvent(new CustomEvent("tangram-pointer-over", { detail: { x: ev.clientX, y: ev.clientY } }));
      };
      const end = (ev: PointerEvent) => {
        if (ended) return;
        ended = true;
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("blur", onBlur);
        el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", end); el.removeEventListener("pointercancel", cancel);
        if (started && ev.type !== "pointercancel") window.dispatchEvent(new CustomEvent("tangram-pointer-drop", { detail: { x: ev.clientX, y: ev.clientY, id, collectionId, tabSide } }));
        if (started) {
          const suppress = (ev: Event) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
          el.addEventListener("click", suppress, true);
          setTimeout(() => el.removeEventListener("click", suppress, true), 0);
        }
        ghost?.remove(); finishDrag();
        window.dispatchEvent(new Event("tangram-pointer-end"));
      };
      const cancel = (ev: PointerEvent) => end(ev);
      const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopImmediatePropagation(); end(new PointerEvent("pointercancel")); } };
      const onBlur = () => end(new PointerEvent("pointercancel"));
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("blur", onBlur);
      el.addEventListener("pointermove", move); el.addEventListener("pointerup", end); el.addEventListener("pointercancel", cancel);

}

export function DragHandle({ id, title, collectionId = null, folder = false }: { id: string; title: string; collectionId?: string | null; folder?: boolean }) {
  return <button type="button" className="note-drag-handle" aria-label={(folder ? "拖动目录：" : "拖动笔记：") + title} title="拖入知识树、收藏夹或阅读区" draggable={false}
    onDragStart={e => { e.preventDefault(); e.stopPropagation(); }} onPointerDown={e => startPointerDrag(e, id, title, collectionId, null, folder)}>⠿</button>;
}
