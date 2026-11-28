import React, { useEffect, useRef, useState } from "react";
import { api, ApiError, fileToBase64 } from "./api";

/* ---------------- 小工具 ---------------- */
export function useToasts() {
  const [list, setList] = useState<{ id: number; msg: string; kind: string }[]>([]);
  const push = (msg: string, kind: "ok" | "err" | "" = "") => {
    const id = Date.now() + Math.random();
    setList((l) => [...l, { id, msg, kind }]);
    setTimeout(() => setList((l) => l.filter((x) => x.id !== id)), kind === "err" ? 5200 : 2600);
  };
  return {
    push,
    node: (
      <div className="toastwrap">
        {list.map((t) => (
          <div key={t.id} className={"toast " + t.kind}>
            {t.msg}
          </div>
        ))}
      </div>
    ),
  };
}

export function Modal({
  title,
  children,
  footer,
  onClose,
  width,
}: {
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  onClose: () => void;
  width?: number;
}) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") {e.preventDefault();e.stopImmediatePropagation();onClose();}
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [onClose]);
  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={width ? { width } : undefined}>
        <header>{title}</header>
        <div className="content">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}

export function StatusBadge({ s }: { s: string }) {
  return <span className={"badge-status " + s}>{s}</span>;
}

export function fmtTime(ts?: number) {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtBytes(n: number) {
  if (!n) return "0 B";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

export function errMsg(e: any) {
  if (e instanceof ApiError) return `${e.code}: ${e.message}`;
  return String(e?.message || e);
}

/* ---------------- 右键菜单 ---------------- */
export type MenuItem = {
  label: string;
  /** 第二行小字，可为空 */
  hint?: string;
  danger?: boolean;
  /** 已选中状态，右侧显示 ✓ */
  checked?: boolean;
  onClick?: () => void;
  /** 有子项时不执行 onClick，改为展开子菜单（这里只做一层） */
  children?: () => React.ReactNode;
};

export function Menu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [expandedGroup, setExpandedGroup] = useState<number | null>(0);

  // 菜单位置要收进视口：贴着右/下边缘右键时不能溢出
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const nx = Math.min(x, window.innerWidth - r.width - 8);
    const ny = Math.min(y, window.innerHeight - r.height - 8);
    setPos({ x: Math.max(8, nx), y: Math.max(8, ny) });
  }, [x, y, expandedGroup]);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    // capture：让菜单先于行的 click 关闭，避免"点菜单却选中了下面的行"
    window.addEventListener("mousedown", h, true);
    window.addEventListener("keydown", k);
    return () => {
      window.removeEventListener("mousedown", h, true);
      window.removeEventListener("keydown", k);
    };
  }, [onClose]);

  return (
    <div className="menu" ref={ref} style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) =>
        it.children ? (
          <div key={i} className="menu-group">
            <button type="button" className="menu-item" aria-expanded={expandedGroup === i} onClick={() => setExpandedGroup(expandedGroup === i ? null : i)}>
              <span className="mi-label">{it.label}</span><span aria-hidden="true">{expandedGroup === i ? "−" : "+"}</span>
            </button>
            {expandedGroup === i && <div className="menu-panel">{it.children()}</div>}
          </div>
        ) : (
          <button
            type="button"
            key={i}
            className={"menu-item" + (it.danger ? " danger" : "")}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
          >
            <span className="mi-label">{it.label}</span>
            {it.hint && <span className="mi-hint">{it.hint}</span>}
            {it.checked && <span className="mi-check">✓</span>}
          </button>
        )
      )}
    </div>
  );
}

/* ---------------- 图片放大 ---------------- */
export function ZoomImage({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const h = () => onClose();
    window.addEventListener("click", h);
    return () => window.removeEventListener("click", h);
  }, [onClose]);
  return (
    <div className="zoomimg">
      <img src={src} alt="" />
    </div>
  );
}

export { api, fileToBase64 };
