// 前端冒烟测试：用 react-dom/server 把组件渲染成字符串。
// 本机不能跑 headless 浏览器（sandbox 拒绝 mojo 管道），所以用 SSR 验证
// "组件树能挂载、import 都对、没有运行时语法错误"——不能验证视觉细节。
//
// 覆盖六层（v5 两栏工作台）：
//   1. App 整体（空数据）—— 两栏骨架、搜索框在侧栏、树不在主区
//   2. 左栏 NavPane —— 搜索、收藏夹、知识树、未归类圆钮、Carets、常驻星标
//   3. 左栏的层级 —— indentOf 的步长规则
//   4. 阅读区 + 详情 + Markdown 渲染器
//   5. 底部 dock（图文收录与总结）
//   6. 未归类气泡
import React from "react";
import { renderToString } from "react-dom/server";
import { App } from "../src/App";
import { NavPane, indentOf } from "../src/tree";
import { DetailPanel, ParentPicker } from "../src/panels";
import { Composer } from "../src/composer";
import { LoosePopover } from "../src/loose";
import { Markdown } from "../src/markdown";
import type { TreeNode } from "../src/api";

globalThis.fetch = async () =>
  ({ ok: true, text: async () => "{}", json: async () => ({}) }) as any;

let bad = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log((ok ? "✓ " : "✗ ") + name + (extra ? `  ${extra}` : ""));
  if (!ok) bad++;
};

/* ---------- 1. App 整体 ---------- */
const html = renderToString(React.createElement(App));
check("渲染出顶栏品牌", html.includes("Tangram"));
check("骨架是 workspace + navcol + stage", html.includes("workspace") && html.includes("navcol") && html.includes("stage"));
check("没有第三栏 detailcol（详情并进主区）", !html.includes("detailcol"));
check("搜索框在侧栏里（nav-search）", html.includes("nav-search"));
check("侧栏有「知识树」分区", html.includes("知识树"));
check("不再出现「待确认」独立页", !html.includes("待确认"));
check("不再出现「图谱」字样", !html.includes("图谱"));
check("不再出现「收件箱」字样", !html.includes("收件箱"));
check("状态栏存在", html.includes("statusbar"));
check("没有 React 错误标记", !html.includes("An error occurred"));

/* ---------- 2. 左栏 ---------- */
const mkNode = (id: string, title: string, depth: number, parentId: string | null, childCount = 0): TreeNode => ({
  id,
  title,
  depth,
  parentId,
  childCount,
  kind: "note",
  level: depth === 0 ? 2 : 0,
  status: "active",
  origin: "human",
  confidence: 1,
  created_at: Date.now(),
  updated_at: Date.now(),
  degree: 0,
  body_md: "",
  raw_text: "",
  has_raw: false,
  summarized: false,
  summary_at: null,
  color: null,
  starred: false,
  starred_at: null,
  asset_captions: "",
});

const list = {
  trees: [
    { id: "r", title: "Agent 工程", kind: "note", level: 2, color: null, childCount: 2, updated_at: Date.now(), size: 4 },
    { id: "w", title: "写作与表达", kind: "note", level: 2, color: null, childCount: 3, updated_at: Date.now(), size: 10 },
  ],
  loose: [],
  total: 2,
  looseTotal: 0,
};

const collections = [
  { id: "col_starred", parentId: null, title: "收藏", isDefault: true, depth: 0, childCount: 0, itemCount: 2, createdAt: 0 },
  { id: "c1", parentId: null, title: "工作", isDefault: false, depth: 0, childCount: 1, itemCount: 1, createdAt: 1 },
  { id: "c2", parentId: "c1", title: "项目素材", isDefault: false, depth: 1, childCount: 0, itemCount: 0, createdAt: 2 },
];

const navHtml = renderToString(
  React.createElement(NavPane, {
    list,
    collections,
    active: "r",
    selected: null,
    starred: new Set(["r"]),
    refreshToken: 0,
    query: "",
    onQuery: () => {},
    hits: [],
    onPickHit: () => {},
    onSelect: () => {},
    onOwnNote: () => {},
    onCreateChild: () => {},
    onMove: () => {},
    onStar: () => {},
    onContext: () => {},
    onCreateTree: () => {},
    onCreateCollection: () => {},
    onCollectionContext: () => {},
    onAddToCollection: () => {},
    onRemoveFromCollection: () => {},
    onMoveCollection: () => {},
    expandCollectionId: null,
    looseCount: 3,
    onOpenLoose: () => {},
  })
);
check("侧栏有搜索框", navHtml.includes("nav-search"));
check("搜索框 placeholder 带 Ctrl+K", navHtml.includes("Ctrl+K"));
check("侧栏有「收藏夹」分区", navHtml.includes("收藏夹"));
check("收藏夹按文件系统嵌套渲染", navHtml.includes("工作") && navHtml.includes("项目素材"));
check("收藏夹使用统一 SVG 图标", navHtml.includes("nav-icon"));
check("侧栏列出两棵树", navHtml.includes("Agent 工程") && navHtml.includes("写作与表达"));
check("侧栏显示直接子项数量", navHtml.includes(">2<") && navHtml.includes(">3<"));
check("文件夹整行展开，无独立箭头槽", navHtml.includes("aria-expanded") && !navHtml.includes('class="caret'));
check("未归类是圆形按钮", navHtml.includes("loose-fab"));
check("未归类按钮带计数徽章", navHtml.includes("loose-fab") && navHtml.includes(">3<"));
check("未归类不再是一长串列表", !navHtml.includes("nav-sec loose"));

/* ---------- 3. 层级缩进规则 ---------- */
check("缩进步长前 4 层是 18px", indentOf(1) - indentOf(0) === 18);
check("第 5 层起步长收到 8px", indentOf(5) - indentOf(4) === 8);
check("depth8 总缩进不超过 112px", indentOf(8) <= 112, `实际 ${indentOf(8)}`);

/* ---------- 4. 阅读区 + 详情 ---------- */
const noop = () => {};
const detailHtml = renderToString(
  React.createElement(DetailPanel, {
    id: "n1",
    onClose: noop,
    onChanged: noop,
    push: noop,
    pickParent: noop,
    starred: false,
    onStar: noop,
    onExport: noop,
  })
);
check("详情页能挂载（加载态）", detailHtml.includes("reader") || detailHtml.includes("detail"));
check("详情页没有「置信度」", !detailHtml.includes("置信度"));
check("详情页没有「关系」面板", !detailHtml.includes("关系（"));

const md = renderToString(
  React.createElement(Markdown, {
    text: [
      "# 标题一",
      "",
      "一段普通文字，带 **粗体** 和 `代码`。",
      "",
      "- 列表项一",
      "- 列表项二",
      "",
      "> 这是一句引用",
      "",
      "```",
      "npm run build",
      "```",
    ].join("\n"),
  })
);
check("Markdown 渲染 h1", md.includes("md-h1"));
check("Markdown 渲染段落", md.includes("<p"));
check("Markdown 渲染粗体", md.includes("<strong"));
check("Markdown 渲染行内代码", md.includes("<code"));
check("Markdown 渲染列表", md.includes("md-list"));
check("Markdown 渲染引用", md.includes("md-quote"));
check("Markdown 渲染代码块", md.includes("md-code"));
check("Markdown 没有注入原始 HTML 字符串", !md.includes("&lt;script"));

/* ---------- 5. 底部 dock ---------- */
const insertHtml = renderToString(
  React.createElement(Composer, {
    targetId: null,
    targetTitle: null,
    onPickTarget: noop,
    onDone: noop,
    push: noop,
  })
);
check("插入态 composer 能挂载", insertHtml.includes("composer"));
check("插入态有输入框", insertHtml.includes("composer-input"));
check("插入态提示平台快捷键", insertHtml.includes("Ctrl+Enter") || insertHtml.includes("⌘Enter"));
check("收录区专注笔记录入，不含模式切换", insertHtml.includes("收录笔记") && !insertHtml.includes("composer-modes") && !insertHtml.includes("询问"));
check("插入态有总结复选框", insertHtml.includes("checkrow") && insertHtml.includes("总结"));

/* ---------- 6. 未归类气泡 ---------- */
const popHtml = renderToString(
  React.createElement(LoosePopover, {
    anchor: null,
    leftBoundary: 280,
    items: [
      {
        node: { ...mkNode("x", "还没归类的一条", 0, null), raw_text: "这是原文的前几十个字" },
        assets: [],
        suggestion: null,
        processing: false,
        jobCount: 0,
      } as any,
    ],
    loading: false,
    onSelect: noop,
    onClose: noop,
    onDragStart: noop,
    onDragEnd: noop,
  })
);
check("未归类气泡能挂载", popHtml.includes("loosepop"));
check("气泡里列出条目", popHtml.includes("还没归类的一条"));
check("气泡条目有拖拽把手", popHtml.includes("grip"));
check("气泡没有全屏遮罩（否则拖不出去）", !popHtml.includes("mask"));

/* ---------- 7. 选择位置弹窗 ---------- */
const pickerHtml = renderToString(React.createElement(ParentPicker, { onPick: noop, onClose: noop }));
check("选择位置弹窗能挂载", pickerHtml.includes("picker"));

console.log(`\n渲染长度 ${html.length} / ${navHtml.length} / ${md.length} 字符`);
if (bad) {
  console.log(`❌ ${bad} 项失败`);
  process.exit(1);
}
console.log("✅ SSR 冒烟通过");
