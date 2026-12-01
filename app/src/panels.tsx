import React, { useEffect, useRef, useState } from "react";
import { api, errMsg, fmtTime, ZoomImage, Modal } from "./ui";
import type { NodeAsset, NodeDetail, PathSeg, TreeNode, TreeRoot } from "./api";
import { beginNodeDrag, finishDrag } from "./drag";
import { shortcut } from "./platform";
import { DragHandle } from "./drag-handle";
import {ModelPicker} from "./models";
import { Markdown } from "./markdown";

type Push = (m: string, k?: "ok" | "err" | "") => void;
type PickedParent = { id: string; title: string } | null;

/* =========================================================
   选择"挂到哪"
   规格：先搜、再按树选。搜索命中要带路径，否则两个同名节点无法区分。
   ========================================================= */
export function ParentPicker({
  title = "放到哪里？",
  current,
  onPick,
  onClose,
}: {
  title?: string;
  current?: string | null;
  onPick: (node: { id: string; title: string } | null) => void;
  onClose: () => void;
}) {
  const [trees, setTrees] = useState<TreeRoot[]>([]);
  const [openRoot, setOpenRoot] = useState<string | null>(null);
  const [rows, setRows] = useState<TreeNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<{ id: string; title: string; path: string }[]>([]);

  useEffect(() => {
    api
      .trees()
      .then((r) => {
        setTrees(r.trees);
        if (r.trees[0]) setOpenRoot(r.trees[0].id);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!openRoot) return;
    setLoading(true);
    api
      .tree(openRoot)
      .then((v) => setRows(v.nodes))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  }, [openRoot]);

  useEffect(() => {
    if (!q.trim()) {
      setHits([]);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const r = await api.search(q.trim());
        const list = await Promise.all(
          r.hits.slice(0, 8).map(async (h) => {
            let path = "";
            try {
              const p = await api.pathOf(h.node.id);
              path = p.path.map((x) => x.title).join(" / ");
            } catch {
              /* 忽略 */
            }
            return { id: h.node.id, title: h.node.title, path };
          })
        );
        setHits(list);
      } catch {
        setHits([]);
      }
    }, 240);
    return () => clearTimeout(t);
  }, [q]);

  return (
    <Modal
      title={title}
      width={620}
      onClose={onClose}
      footer={
        <>
          <button className="ghost" onClick={() => onPick(null)}>
            保存到未归类
          </button>
          <button className="ghost" onClick={onClose}>
            取消
          </button>
        </>
      }
    >
      <div className="field">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜一个已有的节点，或直接在下面选…"
          autoFocus
        />
      </div>

      {hits.length > 0 && (
        <div className="picker-hits">
          {hits.map((h) => (
            <div key={h.id} className="picker-hit" onClick={() => onPick({ id: h.id, title: h.title })}>
              <div className="t">{h.title}</div>
              {h.path ? <div className="p">{h.path}</div> : null}
            </div>
          ))}
        </div>
      )}

      <div className="picker-trees">
        {trees.map((t) => (
          <div key={t.id} className="picker-tree">
            <div className={"picker-treerow" + (openRoot === t.id ? " on" : "")} onClick={() => setOpenRoot(t.id)}>
              <span className="caret">{openRoot === t.id ? "▾" : "▸"}</span>
              <span className="t">{t.title}</span>
              <span className="n">{t.size}</span>
              <button
                className="ghost sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onPick({ id: t.id, title: t.title });
                }}
              >
                选择此位置
              </button>
            </div>
            {openRoot === t.id && (
              <div className="picker-nodes">
                {loading && <div className="hint">加载中…</div>}
                {!loading &&
                  rows
                    .filter((r) => r.id !== t.id)
                    .map((r) => (
                      <div
                        key={r.id}
                        className={"picker-node" + (current === r.id ? " sel" : "")}
                        style={{ paddingLeft: 12 + Math.max(0, r.depth - 1) * 14 }}
                        onClick={() => onPick({ id: r.id, title: r.title })}
                      >
                        <span className="tt">{r.title}</span>
                        {r.childCount ? <span className="n">{r.childCount}</span> : null}
                      </div>
                    ))}
              </div>
            )}
          </div>
        ))}
        {trees.length === 0 && <div className="hint">还没有任何树。取消后先把这条确认成第一棵树。</div>}
      </div>
    </Modal>
  );
}

/* =========================================================
   节点详情

   用户 m01542 的原话是"详情页里那些关系（5）、置信度…我不需要"。
   所以这一栏只放三样东西：**标题 / 正文（总结或原文）/ 原始数据**，
   外加原始图片。面包屑、常驻收藏与关闭放在顶上一条。
   ========================================================= */
export function DetailPanel({
  refreshToken,
  id,
  onClose,
  onChanged,
  onDelete,
  push,
  pickParent,
  starred,
  onStar,
  onNavigate,
  onOpenBeside,
  onExport,
}: {
  id: string;
  refreshToken?: number;
  onClose: () => void;
  onChanged: () => void;
  onDelete: (id: string) => Promise<void>;
  push: Push;
  pickParent: (current: string | null, cb: (p: PickedParent) => void) => void;
  starred: boolean;
  onStar: (id: string, star: boolean) => void;
  onNavigate?: (id: string) => void;
  onOpenBeside?: (id: string) => void;
  onExport: (id: string, title: string) => void;
}) {
  const [d, setD] = useState<NodeDetail | null>(null);
  const [path, setPath] = useState<PathSeg[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [zoom, setZoom] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [summaryModel,setSummaryModel] = useState("");
  const editorRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = editorRef.current;
    if (editing && el) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; }
  }, [editing, draft]);
  const [titleEditing, setTitleEditing] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const pollRef = useRef<any>(null);

  const load = async () => {
    try {
      const [r, p] = await Promise.all([api.node(id), api.pathOf(id).catch(() => ({ path: [] as PathSeg[] }))]);
      setD(r);
      setPath(p.path);
      setTitle(r.node.title);
      let savedDraft: string | null = null;
      try { savedDraft = sessionStorage.getItem("tangram.draft." + id); } catch {}
      setDraft(savedDraft ?? r.node.body_md);
      if (savedDraft != null) { setEditing(true); }
      setErr(null);
      return r;
    } catch (e) {
      setErr(errMsg(e));
      return null;
    }
  };

  useEffect(() => {
    load();
    setEditing(false);
    setShowRaw(false);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [id]);

  useEffect(() => { if (!editing) load(); }, [refreshToken]);

  const startPolling = (before: number | null) => {
    if (pollRef.current) clearInterval(pollRef.current);
    let n = 0;
    pollRef.current = setInterval(async () => {
      n++;
      const r = await load();
      if (!r || r.node.summary_at !== before || n > 60) {
        clearInterval(pollRef.current);
        pollRef.current = null;
        setBusy(false);
        onChanged();
      }
    }, 1500);
  };

  if (err) {
    return (
      <div className="reader">
        <div className="reader-head">
          <div style={{ flex: 1, color: "var(--danger)" }}>{err}</div>
          <button className="ghost sm" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="reader-body">
          <div className="reader-inner hint">这条读不出来，可能已经被删掉了。</div>
        </div>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="reader">
        <div className="reader-head">
          <div style={{ flex: 1 }} className="hint">
            加载中…
          </div>
        </div>
        <div className="reader-body">
          <div className="reader-inner hint">加载中…</div>
        </div>
      </div>
    );
  }

  const n = d.node;
  const primary = d.assets.find((a) => a.role === "primary") || d.assets[0];
  const others = d.assets.filter((a) => a.asset_id !== primary?.asset_id);
  const images = primary ? [primary, ...others] : others;
  // Repeated source headings are hidden only in presentation; stored content stays exact.
  const bodyLines = n.body_md.replace(/\r\n?/g, "\n").split("\n");
  const firstContent = bodyLines.findIndex(line => line.trim());
  const visibleHeading = firstContent >= 0 ? bodyLines[firstContent].trim().replace(/^#{1,6}\s+/, "") : "";
  const rest = bodyLines.slice(firstContent + 1).join("\n").trimStart();
  const displayBody = visibleHeading === n.title.trim() && rest.trim() ? rest : n.body_md;

  const save = async () => {
    setBusy(true);
    try {
      await api.updateNode(id, { title, body_md: draft });
      push("已保存", "ok");
      setEditing(false);
      try { sessionStorage.removeItem("tangram.draft." + id); } catch {}
      await load();
      onChanged();
    } catch (e) {
      push(errMsg(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const summarize = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const before = n.summary_at;
      await api.summarize(id,summaryModel||undefined);
      push(n.summarized ? "正在重新总结…" : "正在总结…", "ok");
      startPolling(before);
    } catch (e) {
      push(errMsg(e), "err");
      setBusy(false);
    }
  };

  const moveTo = () =>
    pickParent(null, async (parent) => {
      try {
        await api.moveNode(id, parent ? parent.id : null);
        push(parent ? `已挂到「${parent.title}」下面` : "已摘出，成为独立的一棵树", "ok");
        await load();
        onChanged();
      } catch (e) {
        push(errMsg(e), "err");
      }
    });

  const setPrimary = async (a: NodeAsset) => {
    try {
      await api.makePrimary(id, a.asset_id);
      await load();
      onChanged();
    } catch (e) {
      push(errMsg(e), "err");
    }
  };

  const detach = async (a: NodeAsset) => {
    if (!window.confirm("从这条笔记上移除这张图？（图片本身会保留）")) return;
    try {
      await api.detachAsset(id, a.asset_id, a.role);
      await load();
      onChanged();
    } catch (e) {
      push(errMsg(e), "err");
    }
  };

  return (
    <div className="reader">
      <div className="reader-head">
        <div className="crumbs small" aria-label="笔记位置">
          {path.length <= 1 ? <span>{n.status === "inbox" ? "未归类" : "笔记"}</span> : path.slice(0,-1).map((p,i) => <React.Fragment key={p.id}>{i > 0 && <span className="crumb-sep">/</span>}<button className="crumb" onClick={() => onNavigate?.(p.id)}>{p.title}</button></React.Fragment>)}
        </div>
        <div className="reader-head-actions" role="toolbar" aria-label="笔记操作">
          {editing ? <>
            <button className="primary sm" onClick={save} disabled={busy}>保存 <kbd>{shortcut("S")}</kbd></button>
            <button className="ghost sm" disabled={busy} onClick={() => {
              setDraft(n.body_md);
              try { sessionStorage.removeItem("tangram.draft." + id); } catch {}
              setEditing(false);
            }}>取消</button>
          </> : <button className="ghost sm" onClick={() => setEditing(true)}>编辑</button>}
          <button className="ghost sm" disabled={editing || busy} title={editing ? "保存后导出笔记" : "导出这篇笔记"} onClick={() => onExport(id,n.title)}>导出</button>
          <button className={"favorite-btn" + (starred ? " on" : "")} aria-label={starred ? "取消收藏" : "收藏"} aria-pressed={starred}
            title={(starred ? "取消收藏" : "收藏") + " (" + shortcut("D") + ")"} onClick={() => onStar(id,!starred)}>{starred ? "★" : "☆"}</button>
          <details className="reader-actions" onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.currentTarget.removeAttribute("open"); e.currentTarget.querySelector("summary")?.focus(); } }} onClick={e => { if ((e.target as HTMLElement).closest("button")) e.currentTarget.removeAttribute("open"); }}>
            <summary aria-label="更多笔记操作" title="更多操作">•••</summary>
            <div className="reader-actions-menu">
              <button onClick={() => setTitleEditing(true)}>重命名</button>
              <button onClick={() => { setEditing(true); }}>编辑正文</button>
              <ModelPicker task="summarize" value={summaryModel} onChange={setSummaryModel} label="总结模型"/>
              <button onClick={summarize} disabled={busy}>{busy ? "总结中…" : n.summarized ? "重新总结" : "生成总结"}</button>
              <button disabled={busy} onClick={async()=>{try{const r=await api.processNote(id);push(r.queued?"已加入自动整理队列":r.reason||"暂未加入队列",r.queued?"ok":"err");await load();onChanged();}catch(e){push(errMsg(e),"err");}}}>提取并整理原始材料</button>
              <button onClick={() => onOpenBeside?.(id)}>在另一栏打开</button>
                      <div className="detail-foot">
          <button className="sm" onClick={moveTo}>
            移动位置
          </button>
          {n.status !== "archived" ? (
            <button
              className="ghost sm danger"
              disabled={busy}
              onClick={async () => {
                if (!window.confirm(`删除「${n.title}」？`)) return;
                setBusy(true);
                try {
                  await onDelete(id);
                  push("已删除", "ok");
                } catch (e) {
                  push(errMsg(e), "err");
                } finally {
                  setBusy(false);
                }
              }}
            >
              删除
            </button>
          ) : (
            <button
              className="ghost sm"
              onClick={async () => {
                await api.updateNode(id, { status: "active" });
                await load();
                onChanged();
              }}
            >
              恢复
            </button>
          )}
        </div>
            </div>
          </details>
        </div>
      </div>

      <div className="reader-body">
        <div className={"reader-inner content-page" + (editing ? " is-editing" : "")}>
        <div className="note-meta">
          <span className="note-type">{editing ? "正在编辑" : n.status === "inbox" ? "未归类" : "笔记"}</span>
          <span className="note-updated">{fmtTime(n.updated_at)}</span>
          <div className="knowledge-drag-card" draggable onDragStart={e => beginNodeDrag(e, id)} onDragEnd={finishDrag} title="拖入知识树归类，或拖入收藏夹">
            <DragHandle id={id} title={n.title} /><span>拖动归类</span>
          </div>
        </div>
        <div className="note-title-block">
          {titleEditing ? <input className="detail-title title-editor" aria-label="笔记标题" autoFocus value={title} onChange={e => setTitle(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { setTitle(n.title); setTitleEditing(false); } }}
            onBlur={async () => {
              const t = title.trim();
              if (t && t !== n.title) { try { await api.updateNode(id, { title: t }); onChanged(); } catch(e) { push(errMsg(e), "err"); } }
              else setTitle(n.title);
              setTitleEditing(false);
            }} />
            : <h1 className="detail-title" draggable onDragStart={e => beginNodeDrag(e,id)} onDragEnd={finishDrag} onDoubleClick={() => setTitleEditing(true)}>{title}</h1>}
        </div>
        <div className="field note-content-section">
          {editing ? (
            <>
              <textarea
                ref={editorRef}
                className="note-body-editor"
                aria-label="笔记正文"
                autoFocus
                placeholder="开始写笔记…"
                value={draft}
                onChange={(e) => { setDraft(e.target.value); try { sessionStorage.setItem("tangram.draft." + id, e.target.value); } catch {} }}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "s") {
                    e.preventDefault();
                    save();
                  }
                }}
              />
            </>
          ) : n.body_md.trim() ? (
            <div className="summarybox">
              <Markdown text={displayBody} onOpenNote={onNavigate} />
            </div>
          ) : (
            <div className="emptybody">
              <div>这条记录还没有内容。</div>
              <button className="sm" onClick={summarize} disabled={busy}>
                让 agent 写一份总结
              </button>
            </div>
          )}

          {n.summarized && n.summary_at ? (
            <div className="hint" style={{ marginTop: 4 }}>
              agent 于 {fmtTime(n.summary_at)} 生成 · 原始数据完整保存在下面
            </div>
          ) : null}
        </div>

        {d.processing && <div className="hint" role="status">整理状态：{({queued:"排队中",running:"处理中",done:"已完成",review:"新草稿待查看",link_only:"链接已保存，暂未取得字幕或音频",needs_input:"需要补充材料或配置",failed:"暂未完成",cancelled:"已取消"} as Record<string,string>)[d.processing.status]||d.processing.status}{d.processing.error?` · ${d.processing.error}`:""}</div>}

        {!!d.materials?.length && <details className="field"><summary>提取材料 · {d.materials.length} 份</summary>{d.materials.filter(m=>m.text.trim()).map(m=><details key={m.id} className="field"><summary>{({ocr:"图片提取",transcript:"字幕或转写",video:"视频来源",visual:"图片内容"} as Record<string,string>)[m.kind]||"原始材料"}</summary><div className="rawtext">{m.text}</div></details>)}</details>}

        {d.processing?.status==="review" && !!d.drafts?.length && <details className="field"><summary>候选草稿 · 正文编辑已保留</summary><Markdown text={d.drafts[0].body_md}/><button className="sm" onClick={async()=>{try{await api.acceptDraft(id,d.drafts![0].id);await load();onChanged();push("已采纳草稿","ok");}catch(e){push(errMsg(e),"err");}}}>采纳这份草稿</button></details>}

        {images.length > 0 && (
          <details className="field source-images" open={!n.body_md.trim()}>
            <summary>原始图片 · {images.length} 张</summary>
            <div className="imggrid">
              {images.map((a) => (
                <div className="imgcell" key={a.asset_id + a.role}>
                  <img src={a.url} alt="" onClick={() => setZoom(a.url)} />
                  <div className="imgops">
                    {a.asset_id !== primary?.asset_id && (
                      <button className="ghost sm" onClick={() => setPrimary(a)}>
                        设为主图
                      </button>
                    )}
                    <button className="ghost sm danger" onClick={() => detach(a)}>
                      移除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}

        {n.has_raw && (
          <div className="field">
            <button className="rawtoggle" onClick={() => setShowRaw((v) => !v)}>
              <span className="caret">{showRaw ? "▾" : "▸"}</span> 原始数据（OCR 识别出的字 / 你粘贴的原文）
            </button>
            {showRaw && <div className="rawtext">{n.raw_text}</div>}
          </div>
        )}


        </div>
      </div>

      {zoom && <ZoomImage src={zoom} onClose={() => setZoom(null)} />}
    </div>
  );
}

/* --------------- 导出 --------------- */
export function ExportDialog({ rootId, rootTitle, onClose, push }: any) {
  const [edgeStyle, setEdgeStyle] = useState("relative");
  const [split, setSplit] = useState(true);
  const [includeAssets, setIncludeAssets] = useState(true);
  const [plan, setPlan] = useState<any>(null);
  const [done, setDone] = useState<any>(null);
  const [busy, setBusy] = useState(false);

  const opts = { root: rootId, edgeStyle, split, includeAssets, depth: 6 };

  const preview = async () => {
    setBusy(true);
    try {
      setPlan(await api.exportPlan(opts));
    } catch (e) {
      push(errMsg(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    setBusy(true);
    try {
      const r = await api.exportRun(opts);
      setDone(r);
      push("导出完成", "ok");
    } catch (e) {
      push(errMsg(e), "err");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    preview();
  }, []);

  return (
    <Modal
      title={`导出「${rootTitle}」`}
      width={620}
      onClose={onClose}
      footer={
        <>
          <button className="ghost" onClick={onClose}>
            关闭
          </button>
          <button onClick={preview} disabled={busy}>
            重新预览
          </button>
          <button className="primary" onClick={run} disabled={busy}>
            导出到磁盘
          </button>
        </>
      }
    >
      <div className="field">
        <label>链接样式</label>
        <select value={edgeStyle} onChange={(e) => setEdgeStyle(e.target.value)}>
          <option value="relative">相对路径（任何 Markdown 编辑器可读）</option>
          <option value="wikilink">[[wikilink]]（Obsidian 双链）</option>
        </select>
      </div>
      <div className="field">
        <label className="legendrow">
          <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} style={{ width: "auto" }} />
          每个节点一个 .md（否则单文件）
        </label>
        <label className="legendrow">
          <input
            type="checkbox"
            checked={includeAssets}
            onChange={(e) => setIncludeAssets(e.target.checked)}
            style={{ width: "auto" }}
          />
          复制原始图片到 assets/
        </label>
      </div>

      {plan && (
        <div className="field">
          <label>
            将生成 {plan.files.length} 个文件 / {plan.assets.length} 张图
          </label>
          <div className="ocrtext" style={{ maxHeight: 220 }}>
            {plan.files.map((f: any) => `${f.name}  (${f.bytes} B)`).join("\n")}
            {plan.assets.length ? "\n\n" + plan.assets.map((a: any) => a.name).join("\n") : ""}
          </div>
        </div>
      )}

      {done && (
        <div className="contradiction">
          已写入：<code>{done.dir}</code>
          <br />
          {done.files.length} 个 Markdown + {done.assetsCopied} 张图
          {done.assetsMissing?.length ? `（${done.assetsMissing.length} 张缺失）` : ""}
        </div>
      )}
    </Modal>
  );
}

export function AskDrawerPrototype({ onClose }: { onClose: () => void }) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  return (
    <aside className="ask-drawer-prototype" aria-label="询问整库笔记原型">
      <div className="ask-head">
        <strong>询问笔记（原型验证）</strong>
        <button className="ghost xs" onClick={onClose}>关闭</button>
      </div>
      <input value={question} onChange={e => setQuestion(e.target.value)} placeholder="输入跨笔记问题…" />
      <button onClick={async () => { const res = await api.askPrototype(question); setAnswer(res.answer); }}>提问</button>
      {answer && <p>{answer}</p>}
    </aside>
  );
}
