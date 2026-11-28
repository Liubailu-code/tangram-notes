import React, { useCallback, useEffect, useRef, useState } from "react";

/**
 * 可拖拽分栏。
 *
 * 规格来自 `research-ui-spec.md`（VS Code / Mattermost / Notion 的实测值）：
 *  - 视觉分隔条 1px，命中区左右各 4px（共 9px）——细线好看，但 1px 拖不住；
 *  - hover 300ms 后才变宽变蓝（`transition-delay`），否则鼠标扫过整屏都在闪；
 *  - 拖动中立刻变色，并且给 body 加类：禁掉文本选择与所有 hover 过渡；
 *  - 双击复位；分隔条本身可聚焦，←/→ 调 8px、Shift 调 32px、Home/End 到极值；
 *  - 宽度写 localStorage，**只在 pointerup 时写**（拖动中每帧写会把主线程写卡）。
 *
 * 为什么不用 CSS `resize` 或 `<iframe>` 式 splitter 库：本项目不许装依赖
 * （npm scripts 被沙箱拦），而且这点逻辑 60 行就够。
 */

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function useStoredWidth(key: string, def: number, min: number, max: number) {
  const [width, setWidth] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(key));
      return Number.isFinite(v) && v >= min && v <= max ? v : def;
    } catch {
      return def;
    }
  });
  const commit = useCallback(
    (w: number) => {
      setWidth(w);
      try {
        localStorage.setItem(key, String(Math.round(w)));
      } catch {
        /* 隐私模式下写不进去，不影响使用 */
      }
    },
    [key]
  );
  return { width, setWidth, commit, def, min, max };
}

export function Resizer({
  width,
  min,
  max,
  /** 分隔条右边的那一栏在变大时为 +1；分隔条左边的那一栏在变大时为 -1 */
  dir,
  onChange,
  onCommit,
  onReset,
  label,
}: {
  width: number;
  min: number;
  max: number;
  dir: 1 | -1;
  onChange: (w: number) => void;
  onCommit: (w: number) => void;
  onReset: () => void;
  label: string;
}) {
  const drag = useRef<{ x: number; w: number; next: number; dir: 1 | -1 } | null>(null);
  const raf = useRef<number>(0);

  const end = useCallback(() => {
    if (!drag.current) return;
    const w = drag.current.next;
    drag.current = null;
    document.body.classList.remove("resizing");
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
    onCommit(w);
  }, [onCommit]);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current) return;
      // rAF 节流：拖动每秒能发几百个 pointermove，直接 setState 会丢帧
      if (raf.current) return;
      raf.current = requestAnimationFrame(() => {
        raf.current = 0;
        if (!drag.current) return;
        const w = clamp(drag.current.w + (e.clientX - drag.current.x) * drag.current.dir, min, max);
        drag.current.next = w;
        onChange(w);
      });
    };
    const up = () => end();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing");
    };
  }, [dir, min, max, onChange, end]);

  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        drag.current = { x: e.clientX, w: width, next: width, dir };
        document.body.classList.add("resizing");
      }}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 32 : 8;
        let next: number | null = null;
        if (e.key === "ArrowLeft") next = clamp(width - step * dir, min, max);
        else if (e.key === "ArrowRight") next = clamp(width + step * dir, min, max);
        else if (e.key === "Home") next = min;
        else if (e.key === "End") next = max;
        else if (e.key === "Enter") next = width > min + 40 ? min : Math.max(width, 260);
        if (next !== null) {
          e.preventDefault();
          onChange(next);
          onCommit(next);
        }
      }}
      title="拖动调宽度 · 双击复位"
    >
      <span className="resizer-grip" />
    </div>
  );
}
