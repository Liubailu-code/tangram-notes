# Tangram 两栏改造 · UI 规范调研（二）

> A 树控件 · B 嵌套收藏夹 · C Agent 输入框 · D 气泡浮层 · E 侧栏分区 · F 两栏布局 · G 落地建议
> 证据：**[实测]** 本机源码/已装应用反查 · **[文档确认]** 官方文档或 W3C 规范 · **[合理推测]** 业界惯例推断
> 实测对象：`app/src/styles.css`、`tree.tsx`、`composer.tsx`、`panels.tsx`、`App.tsx`；VS Code `workbench.desktop.main.css`（836,444 B）；Antigravity IDE 同结构 CSS（1,150,266 B）

## 0. 三个确定性问题（先看这段）

1. **侧栏重叠（第 6 条）是 CSS bug**：`.nav-trees{overflow:auto}`（styles.css:277）既无 `flex` 也无 `min-height:0`；flex 子项默认 `min-height:auto`，内容多高就多高，直接压到下方「未归类」上 [实测]+[文档确认 Flexbox §4.5]。修法见 E1。
2. **收藏按钮"隐藏"（第 5 条）是渲染条件问题**：`tree.tsx:245` 只在 `n.id === selected` 时才渲染 `.rowops`，再叠加 `.rowops{opacity:0}`（styles.css:393）仅 hover 显形 → 未选中行根本没有按钮 [实测]。
3. **箭头不可点（第 4 条）是命中区问题**：`.caret{width:12px;font-size:9px}`（styles.css:345-352）+ 字符 ▸/▾（tree.tsx:241），命中区仅 12×26，低于 WCAG AA 24×24 [实测]+[文档确认]。

## A. 树形展开 / 折叠控件

**A1 推荐值（可直接用）**

```css
.caret{position:relative;flex:0 0 20px;width:20px;height:26px;border:0;padding:0;
  display:grid;place-items:center;background:none;border-radius:4px;color:var(--fg-faint);cursor:pointer}
.caret::after{content:"";position:absolute;inset:0 -2px}             /* 命中区 24×26 */
.caret svg{width:12px;height:12px;transform-origin:center;transition:transform 140ms cubic-bezier(.2,0,0,1)}
.caret[aria-expanded="true"] svg{transform:rotate(90deg)}
.caret:hover{color:var(--fg-dim);background:var(--bg-2)}
.caret:focus-visible{outline:0;box-shadow:0 0 0 3px rgba(59,110,245,.18)}
@media (prefers-reduced-motion:reduce){.caret svg{transition:none}}
```

- 行高 26px 与缩进 16px/级沿用现状 [实测]；VS Code 默认缩进只有 8px（min 4 / max 40），偏窄，不要回退 [实测] `workbench.tree.indent`。
- 旋转 140ms 是改良项：VS Code 的箭头**完全没有 transition，是瞬时的** [实测]；但不要超过 180ms，否则连展多级时"追不上鼠标" [合理推测]。

**A2 各家对照（只有 VSCode 系谱可实测）**

| 产品 | 箭头本体 | 盒子/命中区 | 旋转 | hover |
|---|---|---|---|---|
| VS Code | codicon 字形（非三角、非文本） | 16px 宽 × 行高 22 | `rotate(-90deg)`，**无过渡** | 整行 `list.hoverBackground` |
| Antigravity IDE | 规则与 VS Code 完全一致 | 16 × 22 | 同上 | 同上 |
| Obsidian / Notion / Linear / Finder / Slack | 本机未安装，无数值可反查 | — | — | — |

- [实测] `.monaco-tl-twistie{width:16px;font-size:10px;padding-right:6px;display:flex!important;align-items:center;justify-content:center;transform:translate(3px)}`、`.monaco-tl-twistie:before{border-radius:20px}`、`.monaco-tl-twistie.collapsed:before{transform:rotate(-90deg)}`；遍历 836KB 全表**无任何 transition 作用在 twistie 上**；A 系 IDE 1.15MB CSS 同结论 → 16px/22px 是 VSCode 系谱的稳定取值。
- [实测] `workbench.tree.expandMode` 默认 `"singleClick"`、`renderIndentGuides` 默认 `"onHover"`、`enableStickyScroll` 默认 `true`；资源管理器另传 `expandOnlyOnTwistieClick = a => a.hasNests ? true : …` → **点行只选中，只有点箭头才展开**。
- [文档确认] WCAG 2.2 SC 2.5.8（AA）要求指针目标 ≥ 24×24 CSS px（含间距例外）。https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html

**A3 为什么"小三角"常常点不中**

- 现状命中区 12×26 [实测]，鼠标横向容错只有 ±6px；在 26px 高的行里纵向扫动时极易落到行体 → 触发选中而非折叠，用户感知为"箭头没反应" [合理推测]。
- 9px 字号在 12.5px 正文旁几乎不可见；▸/▾ 宽度随字体（雅黑/苹方/Consolas）变化会让标题起始位抖动。修法不是把三角画大，而是**扩大透明命中区**：视觉 12px、盒子 20px、`::after` 外扩到 24px [合理推测]。

**A4 行点击行为**

| 操作 | 行为 | 依据 |
|---|---|---|
| 单击箭头 | 只折叠/展开，不改选中 | VSCode `expandOnlyOnTwistieClick` [实测] |
| 单击行 | 选中（两栏下＝立即在大内容区打开） | VSCode `list.openMode` 默认 singleClick [实测] |
| 双击行 | 展开/折叠，沿用现状 `onDoubleClick` | [实测] |
| 右键 | 重命名 / 收藏到… / 新建子节点 / 删除 | 现状已有 contextmenu [实测] |
| F2 | 内联重命名 | [合理推测] |

- 双击不要"打开整页"：与单击选中冲突，且与 F2 抢键。打开＝单击，重命名＝F2 [合理推测]。箭头 `onClick` 必须 `stopPropagation()`（现状已做）[实测]。

**A5 图标实现选型**

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| CSS border 三角 | 零依赖、可着色 | 仅 4 向、锯齿、旋转 45° 变形 | 不采用 |
| 字符 ▸▾ | 一行代码 | 宽度随字体变、基线飘、命中区＝字号 | 现状问题源，替换 |
| 内联 SVG chevron | 尺寸精确、stroke 可控、旋转平滑、可 a11y | 需手写一个 svg | ✅ 采用 |

```html
<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M4.5 2.5 9 7l-4.5 4.5"
  fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
```

**A6 行内排布**

```
[缩进16×depth][箭头20/命中24][类型图标14][标题 flex:1 min-width:0][计数][操作24]
                    gap:6px · padding-right:8px · height:26px
```

- 类型图标沿用 `.treerow-icon{width:14px;font-size:11px}` 与四色 k-concept `#7c5cbf` / k-source `#0f8b8d` / k-question `var(--warn)` / k-tree `var(--accent)` [实测]。
- 计数加 `min-width:3ch;text-align:right;font-variant-numeric:tabular-nums`，防数字变化时标题左右跳 [实测已有 tabular-nums]。
- 操作区**禁止** `opacity:0`（见 B5）；层级区分只靠缩进与颜色，不加粗不换字号（现有 `.d1/.d2/.d3` 阶梯正确）[实测]。

## B. 像文件系统一样可层层嵌套的收藏夹

**B1 结论**

- **收藏夹是「容器+引用」，不是标签**：一条笔记可同时出现在多个收藏夹；现有 `nodes.starred` 视为"根收藏夹下的一条引用"，保证 op log 向后兼容 [实测 `setStar(id,boolean)` 现状]+[合理推测]。
- 删除收藏夹**只删引用，不删笔记**；删嵌套夹应保留子夹及其引用（与 Obsidian 相反，见 B3）[合理推测]。

**B2 数据模型（最小改动）**

```ts
collection { id, parent_id|null, name, sort:int, created_at }
bookmark   { id, collection_id|null, node_id, sort:int, created_at, UNIQUE(collection_id,node_id) }
```

- `collection_id = null` 即"根级收藏"；迁移时把 `nodes.starred=1` 写成根级 bookmark [合理推测]。
- 收藏夹不产生 `node` 记录 → 结构上不可能误删笔记 [合理推测]。
- 事件 `collection.created/renamed/moved/deleted`、`bookmark.added/removed` 全进 op log，与既有 `node.starred` 同层 [实测 ADR-0010 已有 `nodes.starred_at` 进 op log 的先例]。

**B3 各家对照**

| 产品 | 形态 | 嵌套 | 一条内容多处 | 删除文件夹 |
|---|---|---|---|---|
| Obsidian Bookmarks v1.2+ | 书签+书签组，可拖拽重排、组可折叠 | 核心**不原生支持**任意嵌套 | — | **移除组会连同组内书签一起移除** |
| Notion Favorites | 平面列表，首次收藏后出现 | 否 | 是（列表内只出现一次） | 仅移出收藏 |
| Bear Pin / Logseq Favorites | 单层 pin / 平铺 | 否 | — | — |
| Finder 侧边栏 | alias 快捷方式 | 否 | 是 | 仅移除别名，原文件不动 |

- [文档确认] Obsidian 官方：可收藏 文件/文件夹/图谱/搜索/小标题/块/链接；可拖拽重排；书签组可展开折叠。https://obsidian.md/help/plugins/bookmarks
- [文档确认] 社区插件 Advanced Bookmarks 把「Nest folders」当核心卖点 → 反证核心插件不支持任意层级。https://github.com/dartungar/obsidian-advanced-bookmarks
- [文档确认] Notion 侧栏 Favorites、页首 ⭐、hover `•••` → Remove from Favorites。https://www.notion.com/help/navigate-with-the-sidebar
- [文档确认] Finder 侧边栏是别名，Control-click → Show in Enclosing Folder。https://support.apple.com/guide/mac-help/mchlp1046/mac
- [合理推测] Bear / Logseq 为单层行为。

**B4 交互规范**

- **新建**：收藏区头部 `+`；新建后原地进入重命名态（input 撑满行宽，Enter 提交 / Esc 取消），空名回退"新建收藏夹" [合理推测]。
- **拖入**：复用现有三段热区 `zoneOf()` before/into/after [实测]；`into` 高亮用 `background:var(--accent-weak);box-shadow:inset 0 0 0 1px var(--accent-line)`（与 `.treerow.sel` 同款）[实测]。
- **拖出到根**：拖到收藏区空白 → 显示落点条，复用 `.treelist.droproot::after{position:sticky;border-top:2px solid var(--accent)}` [实测]。
- **重命名**：F2，或双击标题（不是整行）[合理推测]。
- **删除文案**：`移除「X」及其 3 个收藏？笔记本身不会被删除。`空文件夹不弹确认 [合理推测]。
- **嵌套上限 3 层**（根→L1→L2→L3）；超限时 `into` 热区 `cursor:no-drop` 且不高亮。理由：侧栏 200–420px、每级 16px 缩进，4 级后标题可用宽 <100px [合理推测]。
- **空文件夹保留**，渲染 12px 灰字「空」；不自动清理（误拖出即丢失结构）[合理推测]。

**B5 星标按钮常驻规范**

- **位置**：① 导航树行内右侧常驻；② 详情页标题旁（现状已有 `.detail-head` 的 `.star`）[实测]。两处同源同状态。
- **尺寸**：图标 16px，盒子 24×24；若要更舒适取 28×28（WCAG 下限是 24）[实测现状 22×22]。
- **三态**：未收藏 `☆` `color:var(--fg-faint)` + **`opacity:.6`（绝不能是 0）**；hover `opacity:1` + `background:var(--bg-3)`；已收藏 `★` `color:var(--star)`(`#f6c050`) `opacity:1` [实测既有 token]。
- 选中行里星标同样常驻——必须删掉 `n.id === selected` 条件与 `.rowops{opacity:0}` [实测]；收藏＝加入默认根收藏夹，hover 300ms 后可"收藏到…"指定文件夹 [合理推测]。

## C. Agent 对话式输入框 + 模式选择

**C1 结论**

- **位置取"页面底部固定"（聊天式）**：本场景是"针对当前章节多轮追问"，对话流向下生长；顶部固定是搜索/命令语义，会误导用户以为在"搜"而非在"问" [合理推测]。
- **模式切换用 segmented control**：2 个互斥项且需常驻可见；segmented 适用 2–5 个全可见项，>5 才换 select [文档确认 GitLab Pajamas] https://design.gitlab.com/components/segmented-control/
- 不选：下拉（2 项多点一次不值得）、`/` 或 `@` 前缀命令（可发现性差，只对熟手友好）、单选 pill（与 segmented 视觉等价但边界弱）[合理推测]。
- 现状 composer **完全没有模式控件**，`Enter` 是换行、`⌘/Ctrl+Enter` 才提交（composer.tsx:246-247；`rows={1}` 在 241 行）[实测] → 本次是净新增。

**C2 模式条规格**

```
[ 插入知识 | 询问本章 ]                          作用于: 本节点 › [整个子树 ▾]
```

```css
.composer-modes{display:flex;align-items:center;gap:2px;height:26px;padding:2px;background:var(--bg-2);border-radius:7px}
.mode{height:22px;padding:0 10px;border:0;border-radius:5px;background:none;font-size:11.5px;color:var(--fg-dim);transition:background 120ms linear,color 120ms linear}
.mode.on{background:#fff;color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.06)}
```

- 不做滑动指示器：两个标签宽度不同，滑动会造成文案抖动 [合理推测]；键盘 `⌘1`/`⌘2` 切模式，快捷键提示随 `.composer-kbd` 变化 [实测该类已存在]。

**C3 作用域怎么表达（本场景关键）**

- 三档：**仅本节点 / 本节点及子节点（默认）/ 整个知识领域** [合理推测]。
- 必须是**可见 chip**，不能藏进菜单：`.scope{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border-radius:11px;background:var(--accent-weak);color:var(--accent);font-size:11.5px;max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`（200px 沿用 `.composer-bar .target`）[实测]。
- 插入模式下作用域改称"位置"，复用现有 target 按钮 `<button className="ghost sm target" title="这条要放到哪">` [实测]；提问模式下被问节点在树里加 `.treerow.scope{box-shadow:inset 0 0 0 1px var(--accent-line)}` 作视觉锚点 [合理推测]。

**C4 输入框 / 附件 / 快捷键**

- 高度 `min-height:44px;max-height:180px`（现状）[实测]，到顶后内部滚动、不再撑高，否则挤没阅读区；业界常见上限 160px [文档确认 blend ChatInput] https://github.com/juspay/blend-design-system/blob/e73126871b04f0ba30112f378c5babfe6a85a680/packages/blend/Design-docs/ChatInput/ChatInputDoc.md
- **快捷键分模式**：询问模式 `Enter` 发送 / `Shift+Enter` 换行（聊天惯例）[文档确认]；插入模式 `⌘/Ctrl+Enter` 发送 / `Enter` 换行（沿用现状，长笔记误提交代价高）[实测]。两者都要在 `.composer-kbd` 明示当前生效键。
- 附件 chip：图片 56×56（现状）[实测]；非图片 `height:28px;padding:0 8px;border-radius:6px;background:var(--bg-2);font-size:11.5px`；`×` 由 `opacity:0` 改为 `.55` 常驻、hover 到 1 [实测反向]。
- 发送按钮 32×32 圆形 `background:var(--accent)`；空内容 `opacity:.4;pointer-events:none`；提交中用现有 `.stepper` 四步进度，不用 spinner [实测]。
- 容器沿用 `.composer{max-width:720px;padding:10px 12px 8px;border-radius:12px}`，底部留 12px，上缘 `border-top:1px solid var(--line)` [实测]。

## D. 气泡 / 浮层式面板（未归类）

**D1 结论**

- **anchored popover**，不是居中弹层、也不是抽屉。Radix Popover 默认 `side="bottom" sideOffset=0`；本场景用 `side="top" align="start" sideOffset=8` [文档确认] https://www.radix-ui.com/primitives/docs/components/popover
- 不用居中弹层：打断上下文，且用户要**把卡片拖到左侧树**，遮罩会拦路；不用抽屉：丢掉"浮层属于左下角那个按钮"的空间关联 [合理推测]。
- 尺寸：`width:440px`、`max-height:min(64vh,560px)`、内部滚动 [合理推测]。

**D2 与拖拽的冲突（第 7 条的关键）**

- 浮层锚在左下角按钮 → 展开必然盖住左侧树，用户没法把卡片拖过去 [合理推测]。
- 方案 A（推荐）：**拖拽起手时浮层 `opacity:.35;pointer-events:none`（120ms）但保持打开**，落点后 200ms 自动关 [合理推测]。方案 B：起手收成 56px 横条（只留标题+计数），空白处松手则还原。
- **无论哪种都不能用 `.modal-mask` 全屏遮罩**——遮罩会让"拖到另一栏"彻底不可行 [合理推测]。

**D3 内容布局（十几条未归类）**

- **单列优于网格**：标题是识别主键，440px 分两列后每列仅 ~200px，12.5px 中文只放得下 14 字，截断率过高 [合理推测]。
- 行 `height:48px;padding:0 10px`；左 32×32 缩略图；标题 `flex:1;min-width:0` 省略号；右侧拖拽把手 `⠿` 常驻 `opacity:.5`（现状 `.looserow` 高 34 / 缩略图 24，整体放大一档）[实测]。
- 顶部固定工具条：`未归类 12 条` + 迷你搜索（同 `.nav-search` 规格）+「全部展开」[合理推测]；`.popover-body{overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable}` 防滚动条出现时宽度跳动 [合理推测]。

**D4 动效与关闭**

```css
.pop{transform-origin:var(--radix-popover-content-transform-origin);animation:pop-in 140ms cubic-bezier(.2,.9,.3,1)}
@keyframes pop-in{from{opacity:0;transform:scale(.97) translateY(4px)}to{opacity:1;transform:none}}
```

- 入场 140ms、出场 100ms `cubic-bezier(.4,0,1,1)`；M3 Emphasized decelerate 是 400ms，对 popover 太长 [文档确认 M3 令牌] https://m3.material.io/styles/motion/easing-and-duration/tokens-specs +[合理推测缩短]。
- `transform-origin` 直接用 Radix 暴露的 CSS 变量 [文档确认]；关闭走 `onInteractOutside`（点外部）+ `onEscapeKeyDown`（Esc），关闭后焦点回到圆形按钮 [文档确认]。
- 非模态：**不设焦点陷阱**，Tab 可从浮层自然走到左侧栏 [合理推测]。

**D5 圆形按钮**

```css
.loose-fab{width:40px;height:40px;border-radius:50%;background:var(--bg-1);border:1px solid var(--line-2);position:relative}
.loose-fab:hover{background:var(--bg-3)}
.loose-fab:active{transform:scale(.96)}
.loose-fab:focus-visible{outline:0;box-shadow:0 0 0 3px rgba(59,110,245,.18)}
.loose-fab .badge{position:absolute;top:-3px;right:-3px;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:var(--accent);color:#fff;font-size:10px;line-height:16px;border:1.5px solid var(--bg-1)}
```

- 徽章沿用现成 `.badge{min-width:16px;height:16px;border-radius:8px;font-size:10.5px}` [实测]；>99 显示 `99+`，=0 时隐藏徽章但按钮仍可点（进空态）[合理推测]。
- 对比：Linear/Raycast 的 command palette 约 640px 宽、14px 圆角、居中无锚点 [文档确认] —— 那是"全局搜索"语义，本场景不要混用。

## E. 侧栏分区不重叠的布局规范

**E1 直接替换现有侧栏 CSS**

```css
.nav{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden}
.nav-sec{display:flex;flex-direction:column;min-height:0;overflow:hidden}
.nav-sec.favorites{flex:0 1 auto;max-height:32%}
.nav-sec.grow{flex:1 1 auto;min-height:120px}
.nav-sec.loose{flex:0 0 auto;max-height:34vh;border-top:1px solid var(--line)}
/* 修 bug 的关键三行 */
.nav-trees{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.nav-loose{min-height:0;overflow:auto}
.nav-sec-head{flex:0 0 auto;height:28px;padding:0 10px}
```

- 缺 `min-height:0` 时 flex 子项 `min-height` 自动值＝内容高度，`overflow:auto` 永不触发滚动，只会把兄弟分区顶出去 → 第 6 条成因 [文档确认 Flexbox §4.5]+[实测 styles.css:277]。
- `.nav-trees` 目前既无 `flex` 也无 `min-height`，是**唯一必须改的一处** [实测]。

**E2 高度分配原则**

| 分区 | flex | 上限 | 滚动 |
|---|---|---|---|
| 搜索 `.nav-search` | `0 0 auto` | — | 无（`.nav-hits` 自带 `max-height:40vh`）[实测] |
| 收藏夹 `.favorites` | `0 1 auto` | `max-height:32%` | 内部 `overflow:auto` |
| 知识树 `.grow` | `1 1 auto` | 无上限，`min-height:120px` | 内部 `overflow:auto` |
| 未归类 `.loose` | `0 0 auto` | `max-height:34vh` | 内部 `overflow:auto` |

- 原则：**只有主体（知识树）吃剩余空间**，其余按内容但必须封顶，否则内容一多就抢空间 [合理推测]；每个可滚分区都要各自 `min-height:0`，滚动不共享 [文档确认]。

**E3 分区折叠**

- header 单击切 `aria-expanded`，body 用 `hidden`/`display:none` [合理推测]；折叠后只剩 28px header——现状 `.nav-sec-head{padding:4px 10px}` 无固定高，折叠瞬间会抖，改 `height:28px;padding:0 10px` [实测]。
- 折叠状态写 `localStorage` 键 `tangram.nav.collapsed`（`{favorites,tree,loose}`）[合理推测]。

**E4 其他踩坑**

- `.navcol{position:relative}` 若祖先再加 `transform/filter/will-change`，内部 `position:fixed` 的 `.menu`（styles.css:962）会改以它为包含块而错位 [文档确认 CSS Transforms 创建包含块]。
- `.treerow::before`、`.rootband` 都是 `position:absolute`，依赖 `.treerow{position:relative}`；滚动容器别再套 transform [实测]。
- 多个内部滚动区同时出滚动条会让侧栏宽窄不一，统一 `scrollbar-gutter:stable` 或 `scrollbar-width:thin` [合理推测]。

## F. 两栏布局（导航 + 大内容区）

**F1 结论**

- 保留 `navcol`（260，可拖 200–420）[实测 `useStoredWidth(...,260,200,420)`]；`.stage` 成为唯一内容区，**详情整块替换内容区，删掉第三栏 `detailcol`** [合理推测]。
- 理由：阅读正文需要足够 measure，380px 抽屉装不下（见 F3 换算）[合理推测]。

**F2 垂直结构**

```
.stage (flex column; min-height:0; overflow:hidden)
├─ .reader        flex:1 1 auto; min-height:0; overflow:auto; padding:24px 32px 32px
│   └─ .reader-inner   max-width:620px; margin:0 auto
└─ .chatdock      flex:0 0 auto; padding:12px 12px 8px; border-top:1px solid var(--line)
    └─ .composer  max-width:720px; margin:0 auto
```

- 对话框高度**内容驱动**：44px → 180px 自适应（沿用 `min-height:44px;max-height:180px`）[实测]，收起态 34px（沿用 `.composer.collapsed`）[实测]。
- **不建议做拖高**：内容驱动已够用，拖高会与阅读区抢空间且无稳定预期 [合理推测]；若必须做，手柄 5px / 命中 9px（复用 `.resizer` 的 `inset:0 -4px` [实测]），范围 120–480px。

**F3 阅读宽度（measure）**

- 西文 45–90 字符最舒适 [文档确认 Butterick] https://practicaltypography.com/line-length.html；中文 14px 正文每行 35–45 字为舒适区，>40 字回扫成本明显上升 [文档确认]。
- 换算 `620px ÷ 14px ≈ 44 字` → **`max-width:620px`**，`margin:0 auto` [合理推测]。现状 `.md{font-size:13.5px;line-height:1.72}` [实测]，620px ≈ 45 字仍在区间，行高 1.72 落在中文舒适区 1.7–1.9，保留；标题沿用 `.md-h1 18px / .md-h2 16px / .md-h3 14.5px` [实测]。

**F4 空状态**

- 未选中：内容区居中单行 **"选一条知识，或直接在下面提问"**，`.empty{color:var(--fg-faint);font-size:13px}`，`display:grid;place-items:center`，不放插画 [合理推测]。
- 树为空：侧栏"还没有内容"，焦点给 composer 并保留 placeholder [合理推测]；提问但未选节点：提示"先在左侧选一条知识，我会基于它的内容回答" [合理推测]；搜索无结果沿用 `.nav-hits` 空态 [实测]。

## G. 给这个产品的落地建议（按重要性排序）

1. **先修 `.nav-trees` 的 `flex:1 1 auto + min-height:0`** —— 第 6 条重叠 bug 的唯一根因，一行 CSS 止血。
2. `.caret` 由字符 ▸/▾ 换成 12px SVG chevron，盒子 20px + `::after` 外扩到 24px 命中区，旋转 140ms。
3. 删掉 `n.id === selected` 的渲染条件让星标每行常驻，`.rowops` 由 `opacity:0` 改为 `.6 → hover 1`。
4. 删掉第三栏 `detailcol`，详情整块进 `.stage`，正文 `max-width:620px`。
5. composer 移到大内容区底部，加 segmented「插入知识 / 询问本章」，默认作用域"本节点及子节点"。
6. 收藏区加「新建收藏夹」做成可嵌套树（上限 3 层），首版只做拖入/拖出/重命名/移除。
7. 未归类改底部 40px 圆形按钮 + 计数徽章，点开 anchored popover（440px、单列、`max-height:min(64vh,560px)`）。
8. 浮层与拖拽的冲突用"拖拽时淡到 `.35` 且 `pointer-events:none`、保持打开"解决，绝不做全屏遮罩。
9. 侧栏四分区各自 `min-height:0` + 独立滚动，折叠状态进 `localStorage`，header 固定 28px 防抖。
10. 新动效统一 120–160ms、缓动 `cubic-bezier(.2,0,0,1)`，并补 `prefers-reduced-motion` 兜底。
11. 提问模式用 `Enter`、插入模式用 `⌘⏎`，快捷键提示随模式切换。
12. 收藏夹删除文案必须显式声明"笔记本身不会被删除"——这是容器模型的信任基石。
