import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, fileToBase64 } from "./api";
import type { HomeSuggestion } from "./api";
import { errMsg } from "./ui";
import { shortcut } from "./platform";
import {ModelPicker,useModels} from "./models";

/** 收录先保存原始图文，再按需整理、归类与总结。 */

type Chip = { id: string; file: File; url: string; name: string };
type Phase = "idle" | "uploading" | "processing" | "done" | "error";

export interface ComposerProps {
  /** 插入知识的放置目标；与当前阅读的节点解耦 */
  targetId: string | null;
  targetTitle: string | null;
  onPickTarget: () => void;
  onClearTarget?:()=>void;
  onDone: () => void;
  push: (m: string, k?: "ok" | "err" | "") => void;
  /** 窗口级拖拽把文件塞进输入框的通道（不直接提交） */
  adderRef?: React.MutableRefObject<((files: File[]) => void) | null>;
}

const MAX_IMAGES = 9;
const MAX_BYTES = 10 * 1024 * 1024;

export function Composer(props: ComposerProps) {
  const { targetId, targetTitle, onPickTarget, onDone, push } = props;

  const {open:openModels}=useModels();
  const [captureModel,setCaptureModel]=useState(""), [summaryModel,setSummaryModel]=useState("");

  /* ---------- 收录状态 ---------- */
  const [text, setText] = useState("");
  const [chips, setChips] = useState<Chip[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<{ nodeId: string; suggestion: HomeSuggestion | null } | null>(null);
  const [summarize, setSummarize] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hintSeen, setHintSeen] = useState(false);

  const requestRef = useRef<{ fingerprint: string; id: string } | null>(null);
  const submitLock = useRef(false);
  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      setHintSeen(localStorage.getItem("tangram.composer.used") === "1");
    } catch {
      /* ignore */
    }
  }, []);

  /* ---------- 自适应高度（44 → 180） ---------- */
  const autosize = useCallback(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 180) + "px";
  }, []);
  useEffect(autosize, [text, autosize]);

  /* ---------- 加图片 ---------- */
  const addFiles = useCallback(
    (files: File[]) => {
      const imgs = files.filter((f) => f.type.startsWith("image/"));
      if (!imgs.length) {
        if (files.length) push("这里只能放图片，文字直接敲在下面", "err");
        return;
      }
      setChips((cur) => {
        const room = MAX_IMAGES - cur.length;
        if (room <= 0) {
          push(`一次最多 ${MAX_IMAGES} 张图`, "err");
          return cur;
        }
        const take = imgs.slice(0, room);
        if (imgs.length > take.length) push(`超出 ${MAX_IMAGES} 张的部分没有加入`, "err");
        const next = [...cur];
        for (const f of take) {
          if (f.size > MAX_BYTES) {
            push(`「${f.name}」超过 10MB，跳过了`, "err");
            continue;
          }
          next.push({
            id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            file: f,
            url: URL.createObjectURL(f),
            name: f.name,
          });
        }
        return next;
      });
    },
    [push]
  );

  useEffect(() => {
    return () => chipsRef.current.forEach((c) => URL.revokeObjectURL(c.url));
  }, []);

  useEffect(() => {
    if (props.adderRef) props.adderRef.current = addFiles;
    return () => {
      if (props.adderRef) props.adderRef.current = null;
    };
  }, [addFiles, props.adderRef]);

  /* ---------- 粘贴图片 ---------- */
  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.items || [])
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter(Boolean) as File[];
    if (files.length) {
      // Keep any text in a mixed clipboard payload alongside the image.
      if (!e.clipboardData.getData("text/plain")) e.preventDefault();
      addFiles(files);
    }
  };

  const removeChip = (id: string) => {
    setChips((cur) => {
      const c = cur.find((x) => x.id === id);
      if (c) URL.revokeObjectURL(c.url);
      return cur.filter((x) => x.id !== id);
    });
  };

  const reset = () => {
    chips.forEach((c) => URL.revokeObjectURL(c.url));
    setChips([]);
    setText("");
    setPhase("idle");
    setResult(null);
    setError(null);
  };

  /* ---------- 插入：提交 ---------- */
  const busy = phase === "uploading" || phase === "processing";
  const canInsert = !busy && (chips.length > 0 || text.trim().length > 0);

  const submitInsert = async () => {
    if (!canInsert || submitLock.current) return;
    submitLock.current = true;
    setPhase("uploading");
    setError(null);
    setResult(null);

    const group = "capture";
    const items: any[] = [];
    try {
      for (const c of chips) {
        const b = await fileToBase64(c.file);
        items.push({ kind: "image", group, ...b });
      }
    } catch (e) {
      setPhase("error");
      setError("图片读取失败：" + errMsg(e));
      submitLock.current = false;
      return;
    }
    const t = text;
    if (t.trim()) items.push({ kind: "text", group, text: t });
    if (targetId) for (const it of items) it.parentId = targetId;

    try {
      setPhase("processing");
      const fingerprint = JSON.stringify({ items, summarize,captureModel,summaryModel });
      if (requestRef.current?.fingerprint !== fingerprint) requestRef.current = { fingerprint, id: crypto.randomUUID() };
      const r = await api.capture(items, requestRef.current.id, summarize,{captureProfileId:captureModel||undefined,summaryProfileId:summaryModel||undefined});
      const first = r.results?.[0];
      if (!first?.nodeId) throw new Error("服务端没有返回节点");
      setResult({ nodeId: first.nodeId, suggestion: first.suggestion || null });
      setPhase("done");
      try {
        localStorage.setItem("tangram.composer.used", "1");
        setHintSeen(true);
      } catch {
        /* ignore */
      }
      requestRef.current = null;
      // 清掉输入区，保留结果卡片
      chips.forEach((c) => URL.revokeObjectURL(c.url));
      setChips([]);
      setText("");
      onDone();
    } catch (e) {
      setPhase("error");
      setError(errMsg(e));
    } finally { submitLock.current = false; }
  };

  /* ---------- 键盘：换行与保存 ---------- */
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      reset();
      return;
    }
    if (e.key !== "Enter") return;
    // 输入法组合中不触发（中文输入时 Enter 是选词）
    if (e.nativeEvent.isComposing) return;

    if (e.metaKey || e.ctrlKey) {e.preventDefault();submitInsert();}

  };

  const saveHint = shortcut("Enter") + " 保存";

  return (
    <div className="capture-dock">
      {/* ---------- 输入框 ---------- */}
      <div className={"composer" + (busy ? " busy" : "")}>
        <div className="composer-top">
          <strong className="composer-title">收录笔记</strong>
          <button className="ghost xs model-settings-entry" onClick={openModels}>模型设置</button>
          <span className="composer-context">
            先保存原始内容，再整理归类
          </span>
        </div>

        {chips.length > 0 && (
          <div className="chips">
            {chips.slice(0, 6).map((c) => (
              <div key={c.id} className="chip" title={c.name}>
                <img src={c.url} alt="" />
                <button className="chip-x" onClick={() => removeChip(c.id)} title="移除">
                  ✕
                </button>
              </div>
            ))}
            {chips.length > 6 && <div className="chip more">＋{chips.length - 6}</div>}
          </div>
        )}

        <textarea
          ref={ta}
          className="composer-input"
          aria-label="收录笔记"
          rows={1}
          placeholder={hintSeen ? "粘贴图片、输入笔记或链接…" : "记录文字、截图或链接，默认存入未归类…"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          onDrop={(e) => {
            e.preventDefault();
            if (!e.dataTransfer.types.includes("Files")) return;
            e.stopPropagation();
            addFiles(Array.from(e.dataTransfer.files || []));
          }}
          disabled={busy}
        />

        <div className="composer-bar">
          <button className="ghost sm" onClick={()=>fileInput.current?.click()} disabled={busy} title="添加图片">▤ 图片</button>
          <input ref={fileInput} type="file" accept="image/*" multiple style={{display:"none"}} onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
          <div className="capture-location" role="group" aria-label="保存位置"><span>保存到</span>
            <button className={!targetId?"chosen":""} aria-pressed={!targetId} disabled={busy} onClick={props.onClearTarget}>未归类</button>
            <button className={targetId?"chosen":""} aria-pressed={!!targetId} disabled={busy} onClick={onPickTarget} title="选择归类位置"><span className="ellipsis">{targetId?targetTitle||"已选位置":"选择知识树…"}</span><span aria-hidden="true">⌄</span></button>
          </div>
          <label className="checkrow sm" title="保留原文，并额外生成整理后的笔记"><input type="checkbox" checked={summarize} disabled={busy} onChange={e=>setSummarize(e.target.checked)}/>总结</label>
          <div style={{ flex: 1 }} />
          <span className="composer-kbd">{saveHint}</span>
          <button
            className="primary"
            onClick={submitInsert}
            disabled={!canInsert}
            title={"保存（" + shortcut("Enter") + "）"}
          >
            {busy ? "保存中…" : "保存"}
          </button>
        </div>

        <div className="capture-models"><ModelPicker task="capture" value={captureModel} onChange={setCaptureModel} label="整理模型"/>{summarize&&<ModelPicker task="summarize" value={summaryModel} onChange={setSummaryModel} label="总结模型"/>}</div>
        {!hintSeen && phase === "idle" && (
          <div className="composer-tips">
            <span>支持文字与图片一起保存</span>
            <span>{shortcut("V")} 粘贴 · 或拖入图片</span>
            <span>最多 9 张，每张 10MB</span>
          </div>
        )}
      </div>

      {(busy || phase === "error") && (
        <div className="save-status" role="status" aria-live="polite">
          {busy ? "正在保存原始内容…" : <><span>{error} · 输入内容已保留</span><button className="link" onClick={submitInsert}>重试保存</button></>}
        </div>
      )}

      {result && (
        <div className="resultcard">
          <div className="rc-main">
            <div className="rc-title">已保存到本机</div>
            {targetId ? <div className="rc-sub">已保存到「{targetTitle}」；原始内容完整保留。</div> : result.suggestion?.parentTitle ? (
              <div className="rc-sub">
                建议归入 <b>{result.suggestion.parentTitle}</b>
                {result.suggestion.reason ? <span className="rc-why"> · {result.suggestion.reason}</span> : null}
              </div>
            ) : (
              <div className="rc-sub">可在「未归类」中查看并拖动归类；后台整理不影响已保存的原始内容</div>
            )}
          </div>
          <div className="rc-actions">
            {result.suggestion?.parentId && (
              <button
                className="sm primary"
                onClick={async () => {
                  try {
                    await api.moveNode(result.nodeId, result.suggestion!.parentId!);
                    push("已归类", "ok");
                    setResult(null);
                    onDone();
                  } catch (e) {
                    push(errMsg(e), "err");
                  }
                }}
              >
                就放这里
              </button>
            )}
            <button
              className="ghost sm"
              onClick={() => {
                setResult(null);
                onDone();
              }}
            >
              之后再说
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
