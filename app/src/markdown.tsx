// 极简 Markdown 渲染器。
//
// 为什么不装 react-markdown / marked：这个 demo 的 node_modules 是离线装的，
// 装包受 --ignore-scripts 限制，而且总结的语法范围很窄（标题/列表/引用/代码/粗体/段落），
// 一个 120 行的实现足够，不用为它引入 200KB 依赖 + 一条供应链。
//
// 安全：全程不碰 dangerouslySetInnerHTML，输出的是 React 元素树，
// 所以模型返回的 <script> 只会被当成普通文本显示。

import React from "react";

type Inline = React.ReactNode;

/** 行内的 **粗体** / `代码` / [链接](url) 解析。故意不支持 HTML。 */
function inline(text: string, keyPrefix: string, onOpenNote?: (id:string)=>void): Inline[] {
  const out: Inline[] = [];
  // 一次扫描：** **、` `、[..](..)
  const re = /(\*\*[^*]+\*\*)|(`[^`]+`)|(\[[^\]]+\]\((?:[^()\s]|\([^()\s]*\))+\))|(?:https?:\/\/|www\.)[^\s<>`，。；！？]+/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const k = `${keyPrefix}-i${i++}`;
    if (tok.startsWith("**")) {
      out.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("`")) {
      out.push(<code key={k}>{tok.slice(1, -1)}</code>);
    } else if (/^(https?:\/\/|www\.)/i.test(tok)) {
      let url=tok;
      let tail="";
      while (/[.,;!?:'">]$/.test(url) || (/\)$/.test(url) && (url.match(/\)/g)||[]).length>(url.match(/\(/g)||[]).length)) {tail=url.slice(-1)+tail;url=url.slice(0,-1);}
      out.push(<a key={k} href={url.startsWith("www.")?"https://"+url:url} target="_blank" rel="noopener noreferrer">{url}</a>,tail);
    } else {
      const mm = /^\[([^\]]+)\]\((.*)\)$/.exec(tok);
      if (mm) {
        const href = mm[2];
        const safe = /^(https?:|mailto:|#|\/)/i.test(href) ? href : undefined;
        out.push(
          safe ? (
            <a key={k} href={safe} target={href.startsWith("#note/") ? undefined : "_blank"} rel="noopener noreferrer" onClick={e=>{if(href.startsWith("#note/") && onOpenNote){e.preventDefault();onOpenNote(decodeURIComponent(href.slice(6)));}}}>
              {mm[1]}
            </a>
          ) : (
            <span key={k}>{mm[1]}</span>
          )
        );
      } else {
        out.push(tok);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text, className, onOpenNote }: { text: string; className?: string; onOpenNote?: (id:string)=>void }) {
  const src = String(text || "").replace(/\r\n?/g, "\n");
  const lines = src.split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  const flushParagraph = (buf: string[]) => {
    if (!buf.length) return;
    const t = buf.join(" ").trim();
    if (t) blocks.push(<p key={`p${key++}`}>{inline(t, `p${key}`, onOpenNote)}</p>);
    buf.length = 0;
  };

  // 段落缓存在循环外，遇到块级元素就 flush
  const para: string[] = [];

  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();

    // 围栏代码块
    if (/^```/.test(t)) {
      flushParagraph(para);
      const fence = t.slice(3).trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        body.push(lines[i]);
        i++;
      }
      i++; // 跳过收尾的 ```
      blocks.push(
        <pre key={`c${key++}`} className="md-code" data-lang={fence || undefined}>
          <code>{body.join("\n")}</code>
        </pre>
      );
      continue;
    }

    // 标题
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    if (h) {
      flushParagraph(para);
      const lv = Math.min(6, h[1].length);
      const Tag = (`h${lv}` as unknown) as keyof React.JSX.IntrinsicElements;
      blocks.push(
        <Tag key={`h${key++}`} className={`md-h md-h${lv}`}>
          {inline(h[2], `h${key}`, onOpenNote)}
        </Tag>
      );
      i++;
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flushParagraph(para);
      blocks.push(<hr key={`hr${key++}`} className="md-hr" />);
      i++;
      continue;
    }

    // 引用（可多行）
    if (/^>\s?/.test(t)) {
      flushParagraph(para);
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        body.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      // 引用里允许再来一段 Markdown（常见是引用里的列表），递归渲染
      blocks.push(
        <blockquote key={`q${key++}`} className="md-quote">
          <Markdown text={body.join("\n")} onOpenNote={onOpenNote} />
        </blockquote>
      );
      continue;
    }

    // 有序 / 无序列表（连续同类行合并成一个列表）
    const isUl = /^[-*+]\s+/.test(t);
    const isOl = /^\d+[.)]\s+/.test(t);
    if (isUl || isOl) {
      flushParagraph(para);
      const items: string[] = [];
      while (i < lines.length) {
        const tt = lines[i].trim();
        if (isUl && /^[-*+]\s+/.test(tt)) {
          items.push(tt.replace(/^[-*+]\s+/, ""));
        } else if (isOl && /^\d+[.)]\s+/.test(tt)) {
          items.push(tt.replace(/^\d+[.)]\s+/, ""));
        } else if (/^\s{2,}\S/.test(lines[i]) && items.length) {
          // 续行（缩进的第二行属于上一条）
          items[items.length - 1] += " " + tt;
        } else break;
        i++;
      }
      const Tag = isUl ? "ul" : "ol";
      const L = Tag as "ul" | "ol";
      blocks.push(
        <L key={`l${key++}`} className="md-list">
          {items.map((it, idx) => (
            <li key={idx}>{inline(it, `li${key}-${idx}`, onOpenNote)}</li>
          ))}
        </L>
      );
      continue;
    }

    // 空行 = 段落分隔
    if (!t) {
      flushParagraph(para);
      i++;
      continue;
    }

    // 普通文本：累积成段
    para.push(t);
    i++;
  }
  flushParagraph(para);

  return <div className={className ? `md ${className}` : "md"}>{blocks}</div>;
}
