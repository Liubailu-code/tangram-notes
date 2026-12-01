import type React from "react";

export const dragState: { id: string | null; kind: "node" | "collection" | null; collectionId: string | null; tabSide: "left" | "right" | null; folder: boolean } = {
  id: null, kind: null, collectionId: null, tabSide: null, folder: false,
};

export function beginNodeDrag(e: React.DragEvent, id: string, collectionId: string | null = null, folder = false) {
  e.stopPropagation();
  dragState.id = id;
  dragState.kind = "node";
  dragState.collectionId = collectionId;
  dragState.tabSide = null;
  dragState.folder = folder;
  e.dataTransfer.setData("text/tangram-node", id);
  e.dataTransfer.setData("text/plain", id);
  e.dataTransfer.effectAllowed = "copyMove";
  window.dispatchEvent(new Event("tangram-drag-start"));
  // Keep the source mounted and hit-testable until the native drag has started.
  requestAnimationFrame(() => document.body.classList.add("dragging"));
}

export function finishDrag() {
  dragState.id = null;
  dragState.kind = null;
  dragState.collectionId = null;
  dragState.tabSide = null;
  dragState.folder = false;
  document.body.classList.remove("dragging");
}

export function isNodeDragActive(): boolean {
  return dragState.kind === "node" && Boolean(dragState.id);
}

export function snapshotDragTarget(nodeId: string, fromCollection: string | null = null) {
  return { nodeId, fromCollection };
}
