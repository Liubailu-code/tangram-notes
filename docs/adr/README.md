# 架构决策记录（ADR）

决策一旦落地，**不要修改历史 ADR 的结论**。改变主意就新写一份，并在旧的那份顶部加一行
`Superseded by ADR-XXXX`。这是 ADR 唯一的价值：让后来的人知道"当时为什么这么想"。

| # | 决策 | 状态 |
|---|---|---|
| [0001](0001-tauri-rust-no-python-sidecar.md) | 桌面运行时用 Tauri，AI 编排在 Rust 内，不引入 Python sidecar | Accepted |
| [0002](0002-single-store-sqlite-vec-and-content-addressing.md) | 单存储引擎：SQLite + sqlite-vec + 内容寻址资产，不用 LanceDB、不存路径 | Accepted |
| [0003](0003-event-log-as-source-of-truth.md) | append-only op log 为真相源，materialized 表为投影（HLC + 同事务双写 + replay 校验） | Accepted |
| [0004](0004-conflict-policy-and-merge-semantics.md) | 字段级冲突策略、delete-wins 边、merge redirect；不用 Yjs 做图 | Accepted |
| [0005](0005-ai-proposes-human-confirms.md) | AI 只提议：Inbox 闸门 + 受控关系词表 + 实体消解 | Accepted |
| [0006](0006-image-as-content-dual-representation.md) | 图片是内容本体：双表示并列 + 多图节点 + 派生可追溯 | Accepted |
| [0007](0007-export-chapter-subtree-markdown.md) | 导出以章节子树为单位，Markdown 为唯一格式 | Accepted |
| [0008](0008-multi-domain-trees.md) | 主视图是**多领域知识树**：树=`part_of` 的传递闭包，拖拽挂载是一等操作；通用图退到数据模型层 | Accepted |
| [0009](0009-raw-text-vs-summary.md) | **原始数据与总结分离**：`raw_text` 只增不改、`body_md` 是给人读的那份；归类建议不进 op log；界面只服务主线 | Accepted |
| [0010](0010-workspace-layout-and-composer.md) | **工作台是三栏可调布局**（导航 260 / 主区 / 详情 380，均可拖）；「待确认」页并入侧栏未归类；录入是常驻 composer（图文同组）；树行 26px + 分段缩进 + 500ms 自动展开；颜色用受控 8 色调色板、收藏进 op log | Accepted |
| [0011](0011-two-column-workspace-collections-and-ask.md) | 两栏工作台与收藏夹；询问部分已由 0012 撤销 | Partially superseded |
| [0012](0012-capture-and-summary-only.md) | 移除询问笔记，聚焦图文收录、归类和总结 | Accepted |

> ADR-0008 **修正**了 0005 的适用范围：受控关系词表与候选边审阅仍然存在，但不再进入主流程。
> 0005 本身不构成推翻（AI 仍然只提议、人仍然确认），所以不标 Superseded。
>
> ADR-0009 **进一步收窄**了 0005 的界面形态："人确认"从一个**边审阅队列**换成一次**归类点头**。
> 0005 的结论（AI 永不直接写 active 边、永不绕过人的确认）没有被推翻，被推翻的是"确认什么"。
>
> ADR-0010 **只改界面形态**，不改 ADR-0009 的主线：仍然是"发东西 → 存原始数据 → 判断放哪棵树 →
> 可选总结"。它改的是这条主线**在哪几个框里发生**：待确认不再是一个 Tab，录入不再是一个弹窗，
> 版面不再是固定宽度。ADR-0009 的结论全部保留。

模板：`背景 / 决策 / 后果 / 我们拒绝了什么，为什么 / 什么情况下应该重新审视`
