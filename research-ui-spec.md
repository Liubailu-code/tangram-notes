# 交互规格：本地优先知识树桌面端（Tangram）

> 标注说明：**[实测]** = 本机 VS Code 安装包 `workbench.desktop.main.js/.css` 反查，或本项目 `app/src/styles.css`、`app/src/tree.tsx` 源码实测；**[文档确认]** = 官方文档 / Release Notes / CSS 变量参考 / 开源仓库源码；**[合理推测]** = 无公开数值，按行业惯例与我们的语境推导。本机 Obsidian 的 vault 路径失效、无可运行安装，故 Obsidian 像素值一律来自公开 `workspace.json` 与官方 CSS 变量表，不冒充手测；Logseq 侧栏区间来自其 `left_sidebar.cljs` 源码硬编码。

---

## 1. 左侧导航栏：结构与宽度

### 调研结论

| 产品 | 默认宽 | 可调范围 | 搜索框位置 | 系统分区 | 行高 / 缩进 |
|---|---|---|---|---|---|
| **Obsidian** | **300px**（`workspace.json` 左栏 `"width":300`，多仓库一致）[文档确认] | 最小 200，再往窄拖直接折叠左栏 [文档确认] | **不是常驻输入框**：Search 是一个可打开的侧栏面板，由 ribbon 图标唤出；文件树自己的 header 放 New note / New folder / Sort / Collapse all | 左侧窄 ribbon 图标条（≈44–48px [合理推测]）→ 文件树 → 搜索 / 书签 / 标签 / 反链，各为一个可拖动的 leaf | 4px 网格（`--size-4-1=4px`）[文档确认]；字号/行高由 `--nav-item-size` 控制（默认继承 UI 字号，`--font-ui-small:13px`）；缩进与竖线由 `--nav-item-padding` / `--nav-item-children-padding-start` / `--nav-indentation-guide-width` 控制 [文档确认] |
| **Notion** | 旧版固定 **230px**（notion-wide-sidebar 扩展 README 原话："sidebar was only 230px wide with no option to resize"）[文档确认]；2018-08-21 起可拖拽调宽，且"点击边缘直接收起"[文档确认] | 未公开 | 侧栏 Shortcuts 里的 Search 行 + 全局 ⌘K/⌘P | Shortcuts（≤25 条）+ Sections（≤25 段，可显隐/拖排）；Favorites **首次加星时自动出现** [文档确认] | 「+ New page」行内按钮 **105×28**、radius 6px、hover 只填按钮不填整行 [实测·第三方] |
| **Logseq** | CSS 变量 `--ls-left-sidebar-width`（默认值未公开；社区主题常用 246px）[合理推测] | 拖拽时 `max(min(offset,460),240)` → **240–460px**（`left_sidebar.cljs` 源码硬编码）[文档确认] | 顶部 header 内联搜索/命令输入 | **三个可折叠 group**：Navigations（Journals/All pages/Graph…）、**Favorites（可拖排序）**、**Recent（最近打开）**，各带 count 与 chevron [文档确认] | 条目 `text-sm`（14px）+ `rounded-md`；分组标题 `strong` + 右侧 chevron |
| **Tana** | 未公开 [合理推测 260] | 可拖，**宽度自动持久化**；恢复默认走 ⌘/Ctrl+K 命令 "Reset sidebar width"（不是双击）[文档确认] | 顶部命令/搜索 | Supertags / Tags / 树 | — |
| **Craft** | 未公开 [合理推测 248] | 2025-05 起可拖，**刷新与折叠切换后保持宽度** [文档确认] | 顶部 | 侧栏分区 + 收藏 | — |
| **Heptabase / Bear / Capacities / Linear** | 无官方值 [合理推测 240–260] | 多数可拖 | Bear/Capacities 顶部；Heptabase `Ctrl+V` 切左栏；Linear ⌘K | Bear = Notes（Untagged/Todo/Today/Locked/Archive/Trash）+ Tags 两段；Capacities = Space switcher + Quick Access（+New / 搜索 / AI / 日历） | — |
| 通用经验值 | 常驻侧栏 **240px** 最经典；展开态 240–300；收起态 **48–64px** 图标条 [文档确认·Interface Atlas] | | | | |

**三条结构性结论**：①宽度分布高度集中在 **240–300px**，没有一个成熟产品把主侧栏做到 216px；②侧栏里的"搜索"正在被 ⌘K 取代——Obsidian 是独立面板、Notion 是首项行、Linear/Raycast 干脆只有命令面板；③"收藏/最近"是**一等公民分区**，不是列表里的普通一行（Logseq 甚至给它 drag-reorder）。

### 我们的落地建议

现状问题 [实测]：`.sidebar{width:216px}` + 缩进 `paddingLeft = 10 + depth*18` → depth 4 时吃掉 82px，扣掉 caret 14 + gap 6 + 右 padding 12，文字只剩约 **102px**，4 层就崩。行高 ≈30px（13px×1.55 + 上下各 5px padding）。

- **侧栏默认 260px**，可拖 **200–420**，双击分隔条重置 260；<1100px 窗口宽时默认 220，<880px 自动收起为 56px 图标条（此时只显示树根图标 + 计数，hover 出 flyout）。
- **搜索框放侧栏顶部，sticky**：`.sidebar-head` 内，高 **28px**、左右内边距 12px、圆角 6px、`--bg-2` 底、placeholder 12px `--fg-faint`；下面 8px 处放「＋ 捕获」主按钮（高 28px，`--accent` 描边，`⌘N`）；**不要**再占 topbar 的 270px 宽搜索（topbar 留给面包屑 + 视图切换）。
- **分区顺序**（自上而下，每组一个 11px/uppercase/letter-spacing .04em 的 sticky 标题行，高 24px）：`收藏`（最多 6 条，超出显示"更多…"）→ `领域树`（主体，flex:1 滚动）→ `未归类 Inbox`（底部固定，高 32px，右侧 16px 高计数徽章 `--bg-2`）。收藏区**默认空时隐藏**，第一次收藏时淡入 150ms 并给一次 1px accent 左侧竖条高亮 600ms——抄 Notion "Favorites 首次自动出现"。
- **行高 26px**（不是 30），**缩进步长 16px**，但 **depth ≥ 4 后缩进封顶**（见 §2）；caret 视觉 12px、命中区 20×20，`gap` 4px，行内左 padding 8px、右 padding 8px。
- DOM：

```html
<aside class="sidebar" style="width:var(--w-sidebar)">
  <div class="sidebar-head">        <!-- sticky, 12px padding -->
    <input class="search" role="searchbox" />        <!-- h28 -->
    <button class="capture">＋ 捕获</button>          <!-- h28 -->
  </div>
  <nav class="tree" role="tree" aria-label="领域树">   <!-- flex:1, overflow:auto -->
    <section class="grp"><h3>收藏</h3><ul role="group">…</ul></section>
    <section class="grp"><h3>领域</h3><ul role="group">…</ul></section>
  </nav>
  <footer class="inbox-row" role="treeitem" aria-level="1">未归类 <b class="badge">12</b></footer>
</aside>
```
- 快捷键：`⌘N` 捕获、`⌘K` 命令面板、`⌥⌘S` 折叠/展开侧栏、`↑↓` 树内移动、`→←` 展开/折叠、`⌘↑↓` 跳到首尾。

---

## 2. 深色/浅色树形列表：>4 层的可读性

### 调研结论

| 方案 | 谁在用 | 具体做法与数值 | 代价 |
|---|---|---|---|
| (a) 固定步长 + 折叠箭头 | Notion、Bear、Obsidian 默认 | 步长普遍 **8–18px**：VS Code `workbench.tree.indent` 默认 **8px**（v1.64 起最小 4，我本机读到该键名与 `renderIndentGuides` 选项存在）[文档确认]、行高 `ITEM_HEIGHT=22`[实测]；Obsidian 用 `--nav-item-children-padding-start` 走 4px 网格 [文档确认]；我们当前 **18px**、行高 ≈30px [实测] | 步长 ×4 就吃掉窄侧栏 1/3 宽 |
| (b) 竖向引导线 | **VS Code**（默认 `renderIndentGuides: onHover`，可选 always/never）[文档确认]、**Obsidian**（`--nav-indentation-guide-width`，可 `unset` 关掉）[文档确认]、Tana/Logseq 的 block 缩进线 | VS Code 线色：light `#a9a9a9` / dark `#585858`，非活动线 = 前者 **40% 透明** [实测] | 线多时视觉噪音；深色下低对比会"脏" |
| (c) 面包屑 + 只显示当前分支 | Notion 面包屑（2026-04-24 起 **hover 面包屑项可看同级页**）[文档确认]、Finder 列视图、Linear 详情页 | 详情页顶部一条 `A / B / C`，点击任一级跳转 | 丢失"兄弟节点"上下文，靠面包屑 hover 补偿 |
| (d) 减行高 + 淡色系 | Things 3（95% 中性色，只保留黄/红/蓝/绿/靛蓝语义色）[文档确认]、Notion 侧栏（文字 `rgb(161,158,153)` 弱化非活动项）[实测·第三方] | 行高 24–28；层级靠 **字重 + 透明度**（depth1 = `--fg` / depth≥3 = `--fg-dim`） | 只能区分 2–3 档，再淡就看不清 |
| (e) 拖拽时展开完整层级 | Notion（拖拽时蓝色 guide 条贯穿）、VS Code `dragleave` 100ms 防抖后才收起高亮 [实测] | 拖拽态是一个独立的"临时态"，可以破坏常态约束 | 只解决操作瞬间，不解决浏览 |

**共同点**：没有一个产品靠"无限缩进"解决 Deep Nesting——所有产品都在某个 depth 上**停止增加缩进**（VS Code 还有 `Math.max(22 - tree.indent, 0)` 这种按缩进量反向修正左侧对齐的补丁）。

### 我们的落地建议

推荐组合 = **(b) 引导线（默认开）+ (a) 步长递减 + 封顶**，详情页补 (c)，(d) 只用于字号/颜色分档，(e) 作为拖拽态奖励。

- 缩进 `paddingLeft = 8 + min(depth,4)*16 + max(0, depth-4)*6`：**前 4 层 16px，之后每层只加 6px**，depth 8 时总缩进 **96px**（若线性 16px 会是 136px）。侧栏 260px 下 depth 4 扣掉 caret 20 + gap 4 + 右 padding 8，文字仍留 **≈156px**。
- 引导线：`border-left:1px solid` 画在**每个 depth 的固定 x**（不随子节点 padding 漂移），light `rgba(31,36,48,.10)` / dark `rgba(255,255,255,.10)`；**只画有子节点的层级**，且 hover 该行时把它自己的那条线提到 `.22`。行高 26px 时线的可视节奏刚好；行高 ≤24 时改 `onHover`（抄 VS Code 的 `renderIndentGuides: onHover`）。
- 层级分档（明暗两套都只到 3 档）：depth 1–2 用 `--fg`、depth 3–4 用 `--fg-dim`、depth≥5 用 `--fg-faint`；**字重不变**（变字重会让树抖动）。深色下不要把 `--fg-faint` 用于可点节点（对比度 < 4.5:1）。
- 详情页顶部固定面包屑：高 28px、`13px`、段间 `／`（12px `--fg-faint`），末段可双击重命名；`⌥←` 回上级。
- 第 5 层起不再靠缩进，改为**行首前缀**：显示祖先链尾部 `…/客户/`（11px、`--fg-faint`、最多保留最近 2 层），hover 出完整路径 tooltip——用"文字记忆"替代"空间深度"，这是 Finder 路径栏的思路，比继续加缩进或加色带都稳。
- 深色模式专项：树行 hover 底色 light `rgba(31,36,48,.05)` / dark `rgba(255,255,255,.06)`；选中 `rgba(59,110,245,.12)` + 左侧 2px `--accent`；**不要**在深色下用纯白文字做选中态（眩光）。

---

## 3. 拖拽到折叠节点自动展开

### 调研结论

| 产品 | 悬停延时 | 展开后是否保持 | 落点热区 | 插入指示线 |
|---|---|---|---|---|
| **VS Code** | **500ms**（源码 `Sr(()=>{…isCollapsed(g)&&f.setCollapsed(g,!1)},500,…)`）[实测] | 保持（直到用户手动折叠） | 行内 **4 段**：`case 0/1 → drop-target-before`、`case 2/3 → drop-target-after`；**只有目录节点接受 nest**，返回 `{accept:true,bubble:0,autoExpand:true}` | 2px 线 `list.dropBetweenBackground`；整行"放入"用 `list.dropBackground` light `#D6EBFF` / dark `#062F4A` [实测] |
| **Finder** | 系统 `com.apple.springing.delay` = **0.5s**（可 `defaults write … -float 0.2` 提速）[文档确认] | 进入后**保持展开**；拖离则**自动收回**（spring-loaded 的双向语义） | 整个文件夹 | — |
| **Chrome 标签栏** | **0.5s**（Chromium commit 原文）[文档确认] | 保持 | 标签**中间 1/2**=放入（Windows 从 1/3 改 1/2 便于命中） | — |
| **Obsidian** | 未公开，用户描述"hover 一会儿之后"才展开 [文档确认] | 保持；社区抱怨"不可关闭" | — | — |
| **Notion** | 未公开（只有"蓝色 guide 条"的官方描述）[文档确认] | 保持 | 官方只说蓝色条指示落点 | 蓝色横条 |
| **Flutter TreeReorder** | API `autoExpandDelay`，语义："每次目标改变重新计时，会话结束取消" [文档确认] | — | — | — |

**关键反例**：VS Code 的 `dragleave` 用 **100ms 防抖**（`Sr(()=>this.vb(),100,…)`）[实测]——不做这个防抖，鼠标掠过行内图标就会闪断高亮，这是实践里最容易踩的坑。

### 我们的落地建议

- **三段热区**（我们是「放入容器」和「插入同级」都要的场景，所以取 VS Code 的边段 + Notion 的中段）：行高 26px 时，`top 0–25%` = before、`25%–75%` = into、`75%–100%` = after。**指针离行中心 <6px 视为 into**（比纯百分比更稳，避免误插）。
- **自动展开 500ms**；仅当目标行 `hasChildren && !expanded`；**指针离开该行 100ms 后才取消**（抄 VS Code 的 100ms 防抖）；换行 = `clearTimeout` 重新计时；展开时给子列表 `height 0→auto` 的 **150ms ease-out**，并让目标行背景闪 `--accent 8%` 200ms。
- **展开后保持展开**（Finder 的"拖离即收回"对树是反模式：我们要让用户看到"放进去之后长什么样"）。但**不要**在 drag 结束后自动折叠——保持，且把这次展开记进 undo 栈。
- **插入指示线**：高 **2px**、`--accent`、圆角 1px，**左端 = 目标行的文本起始 x**（即 `8 + min(depth,4)*16`），右端 = 侧栏内边距；线的两端各加 3px 圆点（4×4）便于看清层级。before 画在行 `top -1px`，after 画在 `bottom -1px`。
- **拖到根**：把节点拖到树容器空白区（`padding-bottom:40px` 那片）→ 显示一条贯穿整个宽度的 2px 线 + 文案「移到根级」，drop 后 `parentId=null, order=last`。
- 拖拽视觉：源行 `opacity:.45`、`cursor:grabbing`；`dragstart` 后给 `document.body` 加 `.dragging`（禁掉所有 hover 过渡，减少抖动）；**拖到折叠行 500ms 后**，如果用户继续拖到该行下方，插入线要跟着移到"新展开的第一个子节点之前"。
- 自动滚动：距列表上下边 **24px** 起滚，速度 `clamp(4, distance*0.25, 16)` px/帧，`requestAnimationFrame` 驱动。
- 取消：`Esc` 立即清所有状态；`dragend` 无论如何都清（HTML5 DnD 在 Esc 时不一定触发 dragleave）。
- **兜底（v1 必做）**：触屏/无鼠标场景提供右键菜单「移动到…」→ 搜索式 ParentPicker（复用现有 `ParentPicker`），拖拽不是唯一路径。

---

## 4. 多面板可拖拽调整（resizable panes）

### 调研结论

| 来源 | 分隔条尺寸 | 命中区 | 最小/最大 | 双击重置 | 键盘 | 持久化 |
|---|---|---|---|---|---|---|
| **VS Code** | 视觉 = `--vscode-sash-size: 4px`，**hover 尺寸同为 4px（不放大，只换色/光标）**；配置 `workbench.sash.size` default `20:4`（mac 20 / 其他 4），min 1 / max 20；`workbench.sash.hoverDelay` default **300ms**（配置上限 2000）[实测] | 与视觉同为 4px，没有额外的宽命中层 | 由各视图自身最小宽约束 [合理推测] | — | 不走 ARIA separator（无障碍需自建，见 APG） | 是（`storage.json`） |
| **Mattermost LHS** | 1px 视觉线 | **左右各 8px** 内 hover 才高亮 + `col-resize` [文档确认] | ≤768 不可拖（侧栏隐藏）；769–1199 min 200 / max 264；1200–1679 max 304 [文档确认] | **双击重置默认宽** [文档确认] | — | 是（服务端偏好） |
| **Notion side peek** | 左缘热区 **12px** [实测·第三方] | 同左 | **min 564 / max 1008**，默认 **756**（= 视口一半）[实测·第三方] | 拖完自动回 756 | — | 是 |
| **Tana / Craft** | — | — | — | Tana 靠命令 "reset sidebar width" [文档确认] | — | 是 |
| **W3C APG Window Splitter** | — | — | — | — | `role="separator"` + `aria-valuenow/valuemin/valuemax` + `aria-controls`；←→ 移动、Enter 折叠/恢复、Home/End（可选）、F6 轮换 [文档确认] | — |

**结论**：视觉 1–4px、命中 8–12px、hover 延迟 300ms、双击重置、宽度持久化，这四条是行业共识；VS Code 的 hover **不放大**分隔条（只换色/换光标），值得抄。

### 我们的落地建议

三栏布局：`grid-template-columns: var(--w-nav) 1fr var(--w-detail)`（当前 `.app` 是 `grid-template-rows:46px 1fr 26px`，在三栏外包一层即可）。

- **视觉 1px**（`--line`），**命中区 9px**：用 `::before{inset:0 -4px; cursor:col-resize}` 扩展，父元素 `position:relative`。hover 时视觉线变 **2px `--accent`**，`transition: background 120ms linear 300ms`（延迟 300ms 再变色，抄 VS Code `sash.hoverDelay`）；拖动中立即变 2px 且不再延迟。
- 宽度区间：导航 **200–420**（默认 260）、详情 **320–640**（默认 380）；主内容恒 `1fr` 且 `min-width: 420`。拖动时把 `--w-nav` 写成 px，不用 flex-basis，避免子元素重排时抖动。
- 拖拽实现：`pointerdown` → `setPointerCapture` → 记录 `startX/startWidth`；`pointermove` 用 `requestAnimationFrame` 节流，`width = clamp(start + dx)`；`pointerup` 释放。拖动中 `document.body{user-select:none; cursor:col-resize}` 且给 `iframe/canvas` 加 `pointer-events:none`（否则丢 move 事件）。
- **双击重置**：`dblclick` → 260 / 380，并给 `transition: width 180ms cubic-bezier(.2,0,0,1)`，拖拽中不启用 transition。Tana 用命令、Mattermost 用双击——我们两个都做（双击 + `⌘K → "重置布局"`）。
- **键盘可达**：`<div role="separator" aria-orientation="vertical" aria-label="调整导航栏宽度" aria-controls="tree-pane" aria-valuenow="260" aria-valuemin="200" aria-valuemax="420" tabindex="0">`；`←/→` 步进 **8px**，`Shift+←/→` **32px**，`Home/End` 到极值，`Enter` 折叠到 0 / 恢复上一宽度，`F6` 在三栏间轮换焦点。焦点环：2px `--accent` 外扩 1px，仅 `:focus-visible`。
- **持久化**：`localStorage["tangram.layout.v1"] = {nav:260, detail:380, navCollapsed:false}`；拖动结束（`pointerup`）才写，不要每帧写；启动时读，做一次 `clamp` 防脏数据；提供 `⌘K → 重置布局`。
- 响应式：`<1024px` 详情栏自动收起为 0 并给 `⌘J` 唤出浮层；`<880px` 导航栏收成 56px 图标条。所有断点切换不写 localStorage（只写用户显式拖出的值）。

---

## 5. AI 原生 composer

### 调研结论

| 产品 | 自适应高度 | 图片/附件 | 提交键 | 空状态 | 进度呈现 |
|---|---|---|---|---|---|
| **ChatGPT** | 单行起步向上下长，到上限内滚 | 粘贴 **>5000 字符**自动转附件，可 "Show in text field" 转回 [文档确认]；图片先出缩略图再发送 | Enter 发送，Shift+Enter 换行 | 单行 placeholder 文案 | 流式 token + "思考中"折叠块 |
| **Claude** | 多行，超过 ~8 行内滚 | 单条消息**最多 20 张图**、单张 **≤10MB**、**≤8000×8000**；缩略图排在输入框**上方**、带移除按钮，点缩略图进标注编辑器 [文档确认] | Enter 发送，Shift+Enter 换行 | 场景化建议卡 | "正在分析图片…" 逐条状态 |
| **Raycast** | 单行→多行 | 附件按钮在 composer **左侧**，或输入 `@` 唤出 Add Context；附件**只作用于本条消息** [文档确认] | Enter / ⌘Enter | 命令式提示 | 逐 token |
| **Cursor** | 多行 | 支持 `@` 引用文件/符号 | `⌘L` 开 Chat、`⌘K` 行内编辑、`⌘I` Composer、`⌘⏎` 接受 [文档确认] | — | 分步工具调用列表 |
| **Notion AI** | 单行起 | `/AI` 唤起；**任意新行按空格**唤出 AI [文档确认] | Enter | "press space for AI" | 原位流式写入 |
| 本仓 DSH InputBar | **14 行后转滚动** [文档确认] | 附件 chip | ⌘Enter | — | 步骤列表 |

**共性**：①附件永远在文本**上方**、带删除、只属于本条；②提交后不用 spinner，用**分步状态**；③`@` 是统一的"补上下文"入口。

### 我们的落地建议（替换现有 `CaptureDialog` 的 tab 式设计）

结构（一次可放文字 + 多图 + 多文件）：

```html
<form class="composer" aria-label="捕获">
  <div class="attach-strip" role="list">            <!-- 仅在 attachments.length>0 时渲染 -->
    <figure class="chip chip-img" role="listitem">  <!-- 56×56, radius 8px -->
      <img alt="图 1 · 1200×800" />                 <!-- object-fit:cover -->
      <button class="chip-x" aria-label="移除图 1">×</button>  <!-- 16×16, hover 才显形 -->
    </figure>
    <div class="chip chip-file" role="listitem">    <!-- h28, radius 6px, max-w 200px -->
      <i class="ico"></i><span class="name"></span><button class="chip-x">×</button>
    </div>
  </div>
  <textarea rows="1" placeholder="丢点东西进来：截图、一段笔记、一个链接…"></textarea>
  <div class="composer-bar">                        <!-- h32 -->
    <button type="button" aria-label="添加图片或文件">＋</button>
    <button type="button" aria-label="引用已有节点">@</button>
    <span class="hint">⌘⏎ 提交</span>
    <button type="submit" class="send" aria-label="提交">↑</button>   <!-- 28×28 -->
  </div>
</form>
```

尺寸与状态：
- 容器 `max-width:720px; margin:0 auto; padding:10px 12px 8px; border:1px solid var(--line); border-radius:12px; box-shadow:0 1px 2px rgba(0,0,0,.04)`。`:focus-within{border-color:var(--accent); box-shadow:0 0 0 3px rgba(59,110,245,.12)}`。
- **textarea**：`min-height:44px; max-height:180px`（≈6 行 @13px/1.55）；`height:auto` 由 `el.style.height='auto'; el.style.height=Math.min(el.scrollHeight,180)+'px'` 重算；`overflow-y:auto` 只在超过上限时出现；`resize:none`；placeholder 12px `--fg-faint`。
- **附件条**：`display:flex; flex-wrap:wrap; gap:8px; margin-bottom:8px`；图片 chip 56×56；**超过 6 个折叠成第 7 个 "＋N" 方块**。上限：**9 张图 / 单张 10MB / 单边 ≤8000px**（对齐 Claude 的量级但收紧到 9，避免一次任务过长）。
- **粘贴**：`paste` 事件里有 `image/*` → 立刻生成本地 blob URL 出一张 chip（**不等上传**），并在 chip 上叠加 2px 环形进度；上传完才换成服务端缩略图。粘贴的**纯文本 >3000 字符**时提示「已放入 3 段长文，是否折叠为附件？」（抄 ChatGPT 5000 字符的阈值，但按我们的场景下调）。
- **拖入**：整个 composer 区域 `dragover` 时加 `outline:2px dashed var(--accent); outline-offset:-4px`，`drop` 接收 `DataTransfer.files`；窗口级 dropzone 保留（App.tsx 已有），但要判断落点在 composer 内则不冒泡到全局。
- **提交键**：`⌘/Ctrl+Enter` 提交（`Enter` 换行）；空内容时提交按钮 disabled（`opacity:.4`）；提交中按钮变 `■` 可中止。输入框内 `Esc` 清空草稿（二次 Esc 关面板），`@` 触发节点引用补全（键盘 ↑↓ / Enter 选中）。
- **空状态提示语**（一句，不要问卷式）：`丢点东西进来：截图、一段笔记、一个链接…`；下方 3 条 12px 的操作提示（`⌘V 粘贴图片` / `拖入文件` / `⌘⏎ 提交`），首次使用后隐藏。
- **处理中：不要转圈**。用 4 步 stepper，每步 14px 圆点 + 12px 文案，当前步 200ms 脉冲、完成后变 12px 勾（120ms 缩放）：

```
● 已入库            （拿到 nodeId 即完成，下面立刻显示缩略图）
◐ 正在判断放到哪棵树… （骨架行 3 条，1200ms 未完成则显示"仍在分析…"）
○ 可选：生成总结
○ 完成
```
顶部再放一条 **2px 不定长进度条**（`transform: translateX(-100%) → 100%`，1.4s linear infinite），**不用 spinner**——spinner 传达"不知道多久"，stepper 传达"还剩几步"。每步出现时 `aria-live="polite"`。
- 失败态：该步圆点变 `--danger`，右侧给「重试」链接；已入库的原始数据永不回滚（符合"raw_text 只增不改"）。
- 归类结果用 inline 卡片（不是弹窗）：`建议归入：工作/客户/2024 Q3`，按钮「接受」/「换一个」/「自己选…」，`Enter` 接受、`Tab` 切按钮——这是"AI 提议人确认"原则的落点。

---

## 6. 值得抄的功能（含「子树颜色」与「收藏夹」的核实）

### 调研结论

**子树颜色标记**：**没有一家把它做成默认能力**。Obsidian 核心不支持 folder color，靠社区插件（FolderColor / Colors for Folders Files and Tabs）实现：**10 色循环调色板 + 沿父级无限继承 + 全背景/强调边框两种模式 + 深色下单独设文字色** [文档确认]。Tana 的 supertag 颜色是**全色域取色器 + HEX/RGB/HSV 精确输入**，且官方明确"保证在明暗两套主题下都可读"[文档确认]。Heptabase 标签可上色但**标签不能嵌套**[文档确认]。Things 3 反向示范：95% 中性色，只有黄(Today)/红(deadline)/蓝(tag)/绿(完成)/靛蓝(Evening) 五个语义色 [文档确认]。Notion 的辨识靠 **page icon + cover**（emoji 图标 + 头图），不靠树里的颜色。

**收藏夹**：Obsidian 的 Starred 在 **v1.2（2023-05）被 Bookmarks 取代**，可收藏文件/文件夹/图谱/搜索/标题/块，支持拖拽排序与可折叠分组 [文档确认]；Notion 是右上角星标 → 侧栏 Favorites 段，**首次加星时该段自动出现**，星标按钮 **28×28**、未收藏 `star` 轮廓、已收藏 `starFill` 实心 **`rgb(246,192,80)`**、tooltip "Add to your favorites" / "Remove from your favorites" [实测·第三方]；Bear 的 Pin Tag 只支持**根标签**，嵌套标签不能钉 [文档确认]；Logseq 的 Favorites 是一个可拖排序的独立 group [文档确认]。

### 我们的落地建议

**子树颜色**（必做，但要克制）：
- 只给**树根和一级子节点**上色，深度 ≥2 继承父色（不单独设置）——避免彩虹化。
- 色板 **8 色**，低饱和、明暗两套各一份并保证对比度 ≥4.5:1（抄 Tana 的"双主题可读"承诺）；UI 上用 **6px 圆点 + 树根行左侧 3px 色带**，**不要**给整行铺底色（整行铺色会让树变成色块墙，FolderColor 的 full-background 模式在深色下尤其难用）。
- 入口：右键节点 →「颜色」→ 8 色 + 「无」。**v1 不做自定义 HEX**（Tana 的取色器是 v3 需求）。
- 默认**关闭**（新建领域时随机取一色，但用户可全关）。

**收藏夹**（必做）：星标入口放在**详情页标题右侧**（28×28，未收藏描边 / 已收藏 `#f6c050` 实心）+ 树行 hover 时行尾出现，`⌘D` 收藏当前；侧栏收藏区支持 `drag-reorder`（抄 Logseq），最多 6 条 + "更多"；**首次收藏时收藏区淡入**（150ms）并 toast「已加入收藏，可在侧栏拖动排序」——抄 Notion 的"自动出现"。

**再补 8 个可能漏掉的，按 v1 优先级**：

| 功能 | 成熟做法 | v1？ | 理由 |
|---|---|---|---|
| **⌘K 命令面板** | Linear/Raycast/Notion 全是 ⌘K；`cmdk` 是事实标准（Linear/Vercel/Raycast 都用）[文档确认] | **必做** | 我们已经有搜索框和一堆动作（捕获/导出/折叠/切视图），面板是唯一的统一入口；成本 1 天，收益最高 |
| **最近打开** | Logseq 侧栏 "Recent" 独立 group [文档确认]；Capacities 有 Quick Access | **必做** | 树深了以后"回到刚才那页"是最痛的动作，只要一个 `recent_ops` 派生列表 |
| **面包屑** | Notion 2026-04-24 起面包屑 hover 可看**同级页** [文档确认] | **必做** | 和 §2 的层级可读性同一问题的解；详情页顶部 28px 一行，成本极低 |
| **右键菜单** | Notion 日历/时间线条目 12+ 项；VS Code 树右键含全部操作 | **必做** | 拖拽的兜底（§3）、颜色的入口（§6）、复制的入口；v1 只放 6 项：重命名/颜色/移动到…/复制链接/导出/删除 |
| **空状态引导** | Bear 空列表给"新建笔记"；Notion 空页面给模板 | **必做** | 首次启动时一棵空树 + 一个 composer，必须给"丢第一张图"的箭头指向 |
| **@ 节点引用** | Raycast/Cursor/Notion 的 `@` 统一入口 [文档确认] | **必做（只做跳转）** | 先只支持"插入指向某节点的链接 chip"，不做反向链接面板；比做双链便宜 10 倍 |
| **批量选择** | Notion Shift 多选（日历/画廊）、**无** "N selected" 条；`Shift+↑↓` 扩选 | **v1.1** | 我们的删除/移动单条就够用；批量选择一旦做就要配批量操作条，成本翻倍 |
| **历史版本** | Notion 页面 30 天回收站 + 版本历史；我们天然有 op log | **v1.1** | 我们"op log 是唯一真相源"，做版本回放几乎免费，但 UI（时间轴 + diff）不便宜；先把 op log 存全，v1.1 再开面板 |
| **键盘全流程（`j/k` + `h/l`）** | Vim 系用户期待；Logseq 全键盘 | **v1.1** | 和命令面板一起做，先保证 ⌘K / ↑↓ / →← / ⌘⏎ 四条链路通 |
| **拖到侧栏树根 / 拖到 Inbox** | Finder/Notion 都能拖到容器空白 | **必做** | 已在 §3 落地（根级放置区 + Inbox 作为 drop target）；不做的话"移出子树"只能靠菜单 |

**明确不做（v1）**：多选拖拽、跨库移动、自定义 HEX 颜色、树内联编辑（先走详情页重命名）、折叠动画的弹簧效果、拖拽排序的自动布局（必须先有手动 order 列）。
