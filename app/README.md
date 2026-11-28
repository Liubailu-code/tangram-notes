# GitHub 维护入口 · 2026-11-28

从仓库克隆后，使用 Node.js 22，在本目录执行 npm ci、npm run build、npm start。Vite 前端产物位于 /static/，笔记原图保留 /assets/；受限环境仍可使用 node scripts/build.mjs。CI 会分别验证 Vite 产物和直接 esbuild 流程。

服务端统一回归入口为 npm run test:server；浏览器分别使用 test:ui、test:agent、test:processing-ui。维护批次和记录来源见 [GitHub 维护说明](../docs/github-maintenance.md)。下面保留此前各阶段功能记录；其中“已部署”描述属于当时验收，不代表本次建仓重新执行部署。

---

# 飞书收录与自动整理 · 2026-11-27

- 新增官方 SDK 长连接、私有绑定、文字/截图/富文本收录、最近/未归类/全文搜索及正文分页阅读。
- 飞书菜单按浏览、编辑、资料和管理分层；正文操作统一为“编辑正文”，输入与预览只展示当前任务按钮，返回保留来源与页码。详见 [菜单设计](../docs/feishu-menu-design.md)。
- 原件通过 `saveOnly` 先保存，再由独立队列执行图片提取与文字整理。支持“仅保存：”关闭单次自动处理。
- 本机可运行 `npm run setup:feishu` 配置，再 `npm start`；服务器首次配置与测试步骤见 [飞书接入说明](../docs/feishu-capture-setup.md) 和 [服务器运行说明](../docs/feishu-server-runbook.md)。
- 验收：`npm run test:feishu`（43 项），`npm run test:processing`（28 项处理 + 8 项渠道集成 + 10 项备份/迁移），另有 5 项材料/草稿浏览器检查。实际截图提取和笔记生成已通过。
- 图片下载需要 `im:message:readonly` 等资源接口接受的消息读取权限；只有 `im:resource` 不够。新版保留错误码并提示正确权限，可恢复原失败图片，无需重发。
- 服务根目录支持 `TANGRAM_ROOT`，默认由应用路径定位到项目数据目录，适用于 Windows 与 Linux；仅监听回环地址。

以下为已有功能记录。

本机笔记已增量迁入云端，使用与剩余事项以 [当前执行清单](../docs/capture-current-status.md) 为准。视频概要只基于取得的字幕/音频，不根据分享标题编造内容。

---

# 笔记收录与总结 · 2026-11-27

- 产品主线收敛为：收录原始图文 → 整理归类 → 按需总结 → 阅读与编辑。
- 底部只保留“收录笔记”，取消输入模式切换、询问快捷键、资料拖入、多轮对话及回答保存。
- 未归类卡片可直接删除并撤销；保存位置同组选择，默认未归类。
- 打开未归类笔记时，标签页以淡黄色提示；详情不显示黄色建议块。直接把标签页拖到知识树即可归类，成功后恢复普通标签颜色，笔记保持打开。
- 模型设置只保留“收录整理”和“笔记总结”，支持默认模型与单次选择、配置保存和连接测试。
- 普通粘贴链接保持蓝色可点击；支持 OpenAI 兼容、Anthropic Messages 和 Ollama 本地兼容接口，密钥由本机服务保存。
- 原始文字、图片、已有笔记和已配置模型继续保留。旧模型配置读取时忽略询问默认项；已有历史会话表不执行破坏性清理，新数据库不再创建会话表。
- 原询问与会话接口已移除。设计与边界见 [收录与总结设计](../docs/note-agent-design.md)，决策见 [ADR-0012](../docs/adr/0012-capture-and-summary-only.md)。
- 回归命令：npm run test:agent（39 项接口与浏览器检查）、npm run test:ui（97 项）、npm run test:workspace（27 项存储与 9 项重启/OCR 检查）。

以下是此前版本记录；与本节冲突时以本节为准。

---

# 笔记优先工作台 · 2026-11-27

- 根与子目录整行点击展开，不进入右侧、不占标签；搜索、收藏和面包屑中的目录也只定位导航。
- 去掉知识树和收藏夹独立箭头，用文件夹状态图标、缩进、引导线和字重表达结构。
- Tangram 合并到侧栏，移除全宽应用栏；采用系统字体、浅灰导航、白色文档与紧凑控件。
- 正文直接占据阅读区域；编辑画布无边框、同宽且随文字增高；编辑/保存/取消/导出集中在顶部。
- 空目录持久化；已有目录正文通过“本节笔记”入口阅读。旧工作区自动清理目录标签。
- 录入开关始终可见，初始收起并记住偏好；拖标签自然分栏继续保留。
- 验证：85 项 Chrome 交互、27 项存储、9 项重启/OCR、SSR、类型检查和构建。见 [设计规范](../docs/workspace-design-system.md)。

以下为前轮历史记录；冲突时以本节为准。

---

# 阅读与整理精简更新 · 2026-11-27

- 录入开关固定在阅读区底部，支持 Ctrl/Command+Shift+Space。
- 拖动上方标签到阅读区右侧即可分栏；可跨栏拖动，空栏自动关闭。窄窗口拖到下半区。
- 目录只显示条目标题和层级，正文单独切换；标题、正文、目录都从导航旁的左边缘开始。
- 次要操作集中到“更多”；树和收藏夹箭头缩小，普通星标和子夹按钮不再始终占位。
- 浏览器专项已覆盖 68 项，包含新交互、章节草稿恢复与原有保存回归。依据与规则见 [设计规范](../docs/workspace-design-system.md)。

以下为前轮记录；与本节冲突时以本节为准。

---

# 工作台重设计 · 2026-11-26

先完成 [完整功能清单与竞品调研](../docs/workspace-feature-inventory.md)，再形成 [设计规范与实施计划](../docs/workspace-design-system.md)，据此实现本轮界面。

- 阅读区改为多标签工作台，支持双笔记并排、独立滚动、可调比例、恢复已打开笔记与布局；单栏与双栏切换保留标签。
- 打开知识树或章节时先展示直接子项目录，再展示概览；笔记按路径、类型、标题、正文、原始材料分层。
- 未归类面板默认靠近导航；顶栏可拖动位置，右下角可调整尺寸；其中笔记提供整卡原生拖动和指针拖动手柄两种路径。
- 树的手动展开与拖拽临时展开分开：悬停 300ms 临时展开；离开整条分支 220ms 自动收起；手动打开的分支保持。
- 392px 内嵌预览有专门布局：目录抽屉、全宽阅读、上下对照；拖动时自动露出目录，面板让出落点。
- 阅读、编辑和录入使用统一设计 token；窄窗口重新打开已有笔记时默认收起录入区。

本轮浏览器专项覆盖 49 项，含真实鼠标操作、面板移动、两种笔记拖动、临时分支恢复、双栏、草稿、键盘、窄屏及保存回归。截图在 app/.tmp/workspace-ui-*/ 下。

以下为先前版本记录；与本轮冲突的界面约定以本轮为准。

---

# 本轮更新 · 2026-11-26

最新交互说明见 [调研与设计决策](../research-ui-spec-3.md)。

- 录入先保存到本机 SQLite，再在可恢复队列中运行 OCR、归类建议和可选总结。请求重试不会重复建卡，图文与任务同事务入库；数据库采用 WAL + FULL，图片经临时文件写入、刷盘后重命名。
- 未归类列表及打开的详情卡片均可拖动；知识树整行承接归类，稳定悬停 300ms 展开，进入即预取；树图标使用统一描边 SVG。
- 从树或未归类拖入收藏夹添加引用；从收藏夹拖到另一夹移动引用。内置收藏与星标保持一致。子夹支持创建、移动、移到最外层、重命名、删除；删夹不删除知识。
- 任意层级可显式标色，使用整行淡染；未设置颜色时继承父级。颜色、选中、拖入反馈各自清晰可辨。
- Windows/Linux 显示 Ctrl，macOS 显示 Command；图片和文字可一起粘贴。保存失败保留输入，保存状态不等待后台模型。

验证（全部使用独立库，不向用户数据库注入测试数据）：

```powershell
npm run test:workspace   # 事务、去重、附件、收藏层级、队列重试、真实服务进程重启及 OCR
npm run test:ui          # Chrome 实际鼠标拖动、子夹、颜色、跨平台提示、响应丢失重试
node node_modules/typescript/bin/tsc --noEmit
```

界面测试使用本机 Chrome，截图和测试库保留在 app/.tmp/ 下。Mac/Linux 已验证提示与快捷键显示分支，原生拖拽在 Windows Chrome 上验证。现有库通过增量建表迁移，无需重建或重新导入。

---

# Tangram Demo · 运行说明

> 这是 `docs/architecture.md` 所描述架构的**可运行垂直切片**。
> 目标不是好看，而是让每一条关键设计都能被验证、被否定、被替换。

## 快速启动

```powershell
cd D:\Myworkbench\app
node scripts/build.mjs          # 前端打包（esbuild 二进制直调，不用 vite）
node server/main.mjs            # 服务启动，默认 http://127.0.0.1:5177
node scripts/seed.mjs           # 可选：塞一批演示数据
```

打开 http://127.0.0.1:5177 —— **两栏工作台**：左栏是「搜索 / 收藏夹 / 知识树 / 未归类圆钮」，右边是整块内容区（面包屑 + 标题 + 正文 + 原图 + 折叠的原始数据），底部是一个常驻对话框。左栏与内容区之间的分隔条能拖（也能用键盘 `←/→`，双击复位），宽度存 localStorage。

**主线只有一条**：把图片和/或文字丢进底部输入框（可以一次放 9 张图 + 一段话，它们算**同一条**知识）→ 原始数据原样存下来 → agent 读一遍，判断该放进哪棵树 → 你从未归类里把它拖到树上（可以顺手让 agent 写一份总结）→ 总结出来的 Markdown 就是这棵树里那一行的正文，原始图片和原始文字一直挂在它下面。

底部收录区支持文字与图片一起保存（最多 9 张、每张 10MB）；Enter 换行，Ctrl/⌘+Enter 保存，可勾选生成总结。

未归类是左下角的圆钮 + 气泡浮层：**没有全屏遮罩**，所以可以把里面的一条直接拖到左边的树上；悬停 500ms 自动展开那一层，不用先点进树再拖。

详情页只展示三样东西：**总结正文、原始数据、原图**。关系词表、置信度、来源、层级这些内部概念不再出现在界面上——它们是实现细节，不该让用户学。

**环境没有 Rust 工具链**（`link.exe` 缺失），所以这一版是 Node 单进程实现。
架构里的进程边界（IPC / Gateway / Repository）仍然存在，只是换成 HTTP 与模块边界。

## 验证清单

```powershell
node scripts/maintask-check.mjs  # 主线闭环：发内容 -> 存原文 -> 建议归类 -> 勾选总结 -> 树里展示总结+原图
node scripts/e2e.mjs             # 端到端：造图 -> OCR -> 未归类 -> 确认入库（含总结）-> 搜索 -> 树操作 -> 导出 -> 重放一致
node scripts/tree-check.mjs      # 多领域树专项：跨树挂载 / 祖先链 / 环检测 / 摘下成新树 / 挂回复用软删边
# 界面结构冒烟（无 headless 浏览器，只能验结构）。必须先打成 CJS：
#   & node_modules\@esbuild\win32-x64\esbuild.exe scripts\ssr-smoke.tsx --bundle `
#       --outfile=.tmp\ssr-smoke.cjs --format=cjs --platform=node --target=node22 `
#       --jsx=automatic --loader:.tsx=tsx --loader:.ts=ts
#   node .tmp\ssr-smoke.cjs
```

它检查的东西，就是这个 demo 真正承诺的东西：

| 检查 | 对应设计 |
|---|---|
| `replay` 一致（事件重放 == 当前投影） | ADR-0003 §3.5 |
| 原始数据只增不改，总结不覆盖原文 | ADR-0009 |
| 总结进 `body_md` 且 `summary_at` 有值，原文仍在 | ADR-0009 |
| 未归类只有"建议放哪 + 理由"，没有候选边与置信度 | ADR-0009 / ADR-0010 |
| 一张图拖两次只存一份字节 | ADR-0002 内容寻址 |
| 多张图挂到同一节点，`primary` 至多一张 | ADR-0006 |
| AI 产出的节点在未归类 | ADR-0005 |
| 中文单字 / 双字 / 英文都能搜到（原文与总结都进索引） | FTS5 单字切分（§7） |
| 多棵领域树各自独立索引，树内 depth 正确 | ADR-0008 |
| 拖拽挂载跨树成功、挂到自己子孙被拒（`would_cycle`） | ADR-0008 §8.3 |
| 挂回原父节点复用软删边（不撞 `UNIQUE(src_id,dst_id,rel)`） | ADR-0008 |
| 导出只收该树 `part_of` 可达的子树 + 图片为真图片 | ADR-0007 |
| 合并产生 redirect、不物理删点 | ADR-0004 |
| 三栏骨架（旧）→ **两栏**：左栏搜索 + 收藏夹 + 知识树 + 未归类圆钮，无「待确认」Tab、无「图谱」字样 | ADR-0010 / ADR-0011 |
| 树行缩进 `indentOf(1)-indentOf(0)===18`、`indentOf(5)-indentOf(4)===8`、depth8 ≤112px | ADR-0010 §8.2 |
| 折叠箭头是 16px SVG chevron（28px 命中盒、`open` 类）、叶子节点渲染 `caret-spacer` | ADR-0011 §A |
| 收藏夹可嵌套（`parentId` 渲染成子夹）+ 默认「收藏」夹展开显示条目与常驻 `★` | ADR-0011 §B |
| 未归类是 44px 圆钮 `loose-fab` + 计数徽章，不是一长串列表 | ADR-0011 §D |
| 未归类气泡 `loosepop` 停在 composer 上方且**没有全屏遮罩**（否则拖不出去） | ADR-0011 §D |
| composer 只保留图文收录与可选总结 | ADR-0012 |
| 详情页无「置信度」「关系（）」 | ADR-0009 |
| `node.recolored` / `node.starred` 可重放且不改 `updated_at` | ADR-0010 |

## demo 与生产设计的差异（诚实清单）

| 设计文档 | demo 实现 | 为什么 |
|---|---|---|
| Tauri + Rust | Node 22 + `node:sqlite` | 本机**没有 Rust 工具链**（`link.exe` 缺失，`cargo build` 报 `拒绝访问 (os error 5)`） |
| blake3 内容寻址 | `sha256` | Node 标准库无 blake3；`AssetStore` 接口不变，换实现只动一个函数 |
| 真实 embedding | 字符 n-gram 哈希伪嵌入 + 覆盖率护栏 | 不联网、不下载模型；接口签名与真实 embedding 一致 |
| 云 Vision API / GPT-4o | 本地 Windows.Media.Ocr + 规则抽取/规则总结 | BYOK 模式：没配 key 时整条链路也能跑通，这本身证明了 Gateway 可替换 |
| sqlite-vec | 内存暴力点积 | 扩展加载在受限进程里不稳定；检索契约不变 |
| Canvas 2D 力导向（自研） | **已删除**：主视图改为 DOM 树 | 用户否定了"图"这个形态，见 ADR-0008 |
| Markdown 渲染库 | 手写 `src/markdown.tsx`（约 180 行） | 离线环境装不了包；只支持总结会用到的那几种语法，不用 `dangerouslySetInnerHTML` |
| tauri-specta 生成类型 | 手写 `src/api.ts` | 形状与 `server/api.mjs` 一一对应，迁移时替换成生成物 |
| 拖拽库（dnd-kit 等） | 原生 HTML5 DnD + 30 行热区判断 + `dragState` | 拖拽库会带来自己的 DOM 与 `position:fixed` 浮层，和"行内插入线"冲突 |
| 虚拟滚动 | 无（单树 ≤ 2000 节点够用） | M4 才做；现在靠默认折叠 2 层 + 搜索 |
| 拖拽同级排序 | **没做**：`nodes` 无 `order_key`，before/after 语义上等于 into | v4 的已知缺口，见 ADR-0010 "已知没做" |

## 目录

```
app/
  server/
    main.mjs            装配（依赖注入）
    api.mjs             HTTP 路由 = IPC 层
    store.mjs           EventStore：唯一写入口 apply() + migrate()
    project.mjs         reduce()（纯函数）/ project()（事件 -> 表）
    tree.mjs            多领域树：listTrees / treeOf / ancestorsOf（内存邻接表 + DFS）
    domain.mjs          受控关系词表、校验、冲突策略
    search.mjs          FTS5 + 伪向量 + 图距离，RRF 融合
    ingest.mjs          摄取管线：makeTitle / summarizeNode / suggestHome
    llm.mjs             ModelGateway（task 路由、用量记账、BYOK）
    jobs.mjs            jobs 表 + 单 worker（OCR / extract / summarize 异步、可恢复）
    assets.mjs          内容寻址资产仓库
    export-plan.mjs     ExportPlan 纯函数
    export-writer.mjs   FilePlan -> 磁盘
    lib/schema.sql      表结构（与 architecture.md §4 对应）
    scripts/ocr.ps1     Windows.Media.Ocr（GDI+ 解码绕开 WinRT 文件权限）
  src/                  React UI
    App.tsx             两栏骨架 / 宽度状态 / 轮询 / 快捷键 / 右键菜单 / 收藏夹动作 / 全局写动作
    tree.tsx            NavPane（搜索 · 收藏夹树 · 领域树 · 未归类圆钮 · Caret SVG）；
                        500ms 自动展开 + 三段热区 + 行内插入线 + 拖拽时触发
    loose.tsx           LoosePopover：锚定圆钮的气泡浮层（无遮罩，可拖到左树）
    panels.tsx          DetailPanel（面包屑·星标·颜色·正文·原图·原始数据）/ ParentPicker / ExportDialog
    composer.tsx        底部收录区：多图 chip、粘贴、保存位置、可选总结与模型选择
    splitpane.tsx       useStoredWidth + Resizer（指针捕获 / rAF 节流 / 键盘 / 双击复位）
    markdown.tsx        极简 Markdown 渲染（React 元素树，不用 innerHTML）
    ui.tsx              useToasts / Modal / Menu（右键） / StatusBadge / ZoomImage
    api.ts              唯一 HTTP 出口 + 全部 TS 类型 + fileToBase64
    styles.css          浅色主题（约 1440 行）：两栏、树行、收藏夹、气泡、dock、详情、右键菜单
  scripts/              build / e2e / tree-check / maintask-check / seed / ssr-smoke / fix-ps1-bom
data/                   运行期数据：tangram.db + assets/ + exports/
```

## 已踩过的坑（写给下一个改动的人）

1. **PS 5.1 读无 BOM 的 UTF-8 会按 ANSI 解码**，中文注释会吞掉后面的字符，报
   `The Try statement is missing its Catch or Finally block`。所有 `.ps1` 必须带 BOM
   （`node scripts/fix-ps1-bom.mjs`）。
2. **投影必须是事件的纯函数**。`project()` 里任何 `Date.now()` 都会让 `replay()` 永远对不上。
3. **任何状态变更都必须走 `apply()`**。曾经在摄取时直接 `INSERT INTO assets`，replay 立刻
   撞外键。这条铁律不是洁癖，它第二天就还债了。
4. **软删的行仍然占着 `UNIQUE` 索引**。`edges` 的 `UNIQUE(src_id,dst_id,rel)` 不区分
   `deleted_at`，所以"挂回原处"不能 `INSERT` 新行，只能复活旧行（`edge.restored`）或提
   `status`。第一次把节点拖回原位就会撞上。
5. **环检测不要写进 SQL**。带完整路径的递归 CTE 在深树上是指数级；`node.move` 用
   `descendantsOf(id)` 在应用层判环，一条消息就能阻止事故。
6. **esbuild `--minify` 会把中文转成 `\uXXXX`**。用 `Get-Content dist\app.js` 搜中文会
   得到 False，别误判成构建丢了文案。取 HTTP HTML 也要用 `RawContentStream` +
   `[System.Text.Encoding]::UTF8.GetString()`。
7. **"原文"和"正文"必须是两列**。它们曾经挤在 `body_md` 一列里（`> 摘要` + `---` +
   `**OCR 原文**`），结果总结一生成就把用户拍的东西盖掉了。现在 `raw_text` 只增不改、
   `body_md` 是给人读的那份，`node.summarize` 只碰后者。
8. **建议不进 op log**。`node_advice` 是一张普通表，不参与事件重放——它是可丢弃的推测。
   写进 op log 的东西必须是"发生过的事实"。
9. **SSR 冒烟必须打成 CJS**：`--format=esm --platform=node` 会报
   `Error: Dynamic require of "stream" is not supported`（react-dom/server 内部 require
   Node 内置模块）。正确命令见 `scripts/ssr-smoke.tsx` 里的注释。
10. **绝对不要用 pwsh 的 `Get-Content` / `Set-Content` 改源码**。PS 5.1 的
    `Set-Content -Encoding UTF8` 会以 ANSI 读入再写 UTF-8，把中文字符全变成 `U+FFFD`
    （不可逆，转码救不回来）。要么用编辑工具，要么显式
    `[System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)`。
    这次 `tree.tsx` 被毁过一次，只能整份重写。
11. **三栏宽度只在 `pointerup` 写 localStorage**。拖动过程中每帧写既费 IO，又会让
    "拖到一半刷新"留下一个用户没打算保存的值。
12. **`body.dragging` 要禁掉所有 hover 过渡**。拖动时鼠标横扫过几十行，每行都在做
    `background 120ms` 的过渡，浏览器会掉帧，视觉上整棵树在闪。
13. **`/class="treerow sel/` 这种正则匹配不到**：class 实际是 `"treerow d2 sel"`。
    SSR 断言必须写 `/class="treerow[^"]*\bsel\b/`。
14. **侧栏分区重叠的根因是 `min-height:auto`**。`.nav` 是 flex 列，子项默认
    `min-height:auto`，中途插入的长列表会撑破容器、压到下一个分区上。每个可滚动的
    分区都要 `flex:1 1 auto; min-height:0; overflow:auto`，不可滚的头部/底部要
    `flex:0 0 auto`。光加 `overflow:auto` 不够。
15. **浮层里要能拖出去，就不能有全屏遮罩**。未归类气泡最初想用 `Modal` 式遮罩，
    但遮罩会吃掉指针事件，用户"从气泡拖一条到左边的树"这个核心动作直接失效。
    改成锚定 popover；拖拽起手时浮层 `opacity:.35; pointer-events:none` 但**保持打开**。
16. **默认展开的状态要存"被折叠的"而不是"被展开的"**。存展开集合时，默认值来自
    `useState(new Set())`，SSR 首帧渲染成全部折叠、客户端 hydration 后才展开，
    既闪一下又让 SSR 断言测不到。改成存 `collapsedCols`，默认即打开。
