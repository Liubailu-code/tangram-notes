# ADR-0004：字段级冲突策略与合并语义；不用 Yjs 管图

- 状态：Accepted
- 日期：2026-11-24
- 相关：[architecture.md](../architecture.md) §5、§10；[ADR-0003](0003-event-log-as-source-of-truth.md)

## 背景

上一版方案建议"用 Yjs 做同步，每次增删改节点生成操作日志"。这句话把两件不同的事混在一起了：

- **Yjs / Loro / Automerge** 是**协同富文本 / JSON 文档**的 CRDT。它们擅长"两个人同时编辑同一段文字"。
- 本产品的核心数据是**图**：节点集合、有向边、受控关系词表、合并（redirect）。

把图塞进 CRDT 文档会失去：SQL 可查询性（`WHERE status='inbox'`、递归 CTE 遍历、FTS 索引）、迁移能力、以及"合并"这种具有强语义的操作的表达力。

## 决策

1. v1 **不引入任何 CRDT 库**。图结构同步靠 **op log + 字段级策略**（ADR-0003）。
2. 冲突策略逐字段确定，写进 `domain/policy.rs`，v1 就按它写（即使单机用不上）：

| 数据 | 策略 | 实现 |
|---|---|---|
| 标量（`title` `status` `level` `kind` `rel` `weight`） | **LWW**，比较 `(hlc, device_id)` 字典序 | `device_id` 参与比较以打破完全平局，保证所有副本收敛到同一值 |
| 标签集合 | **set-union + tombstone（删优先）** | `node_tags.deleted_at`；`tag.added`/`tag.removed` 事件 |
| 边集合 | **delete-wins** | `edges.deleted_at`；纯并集会"删不掉"（对端又把边并回来） |
| 正文富文本 | CRDT（v2 接 Yjs，存 `body_crdt`） | v1 单机全量写 `body_md`，`body_crdt` 恒 NULL |
| 资产关联 | 内容寻址 + 集合并 | 天然幂等 |
| 合并 | **redirect 事件，永不物理删除** | `node_redirects(from_id → to_id)`，查询时传递解析 |

3. **无向按字典序归一化**：`directed=0` 的边一律存 `src=min(id)`、`dst=max(id)`，避免 `A→B`/`B→A` 双线。
4. **`mergeNodes(keepId, mergeIds[], strategy)` 是一等 use case**，不是"改 parent_id"。必须做四件事：重连边（去重 + 清自环）、迁移 tags/assets、写 redirect、被合并节点 `archived`（不删）。

## 后果

**好的**
- 图始终是**关系模型**，SQL、索引、CTE、FTS、vec 全部可用。
- 合并可撤销：`node.merged` 事件携带 `merged_ids`，撤销时重建节点并反向重连。
- 冲突策略是**可测试的纯函数**：给定两条事件，断言收敛结果。这类测试写一次，v2 上线同步时直接复用。
- 未来接 CRDT 只需要动 `body_crdt` 一列 + 一个编辑组件，不触碰图。

**坏的**
- 需要自己实现 LWW 与 tombstone 的合并逻辑（约 100–200 行 + 测试）。相比 Yjs 开箱即用，这是真实成本，但换来的是图的可查询性。
- 正文在 v2 接入 CRDT 前，多端并发编辑同一张卡片会丢字（LWW）。v1 单机无此问题；v2 的首个版本应通过"同一时刻只允许一台设备编辑"或"接 CRDT"来消除。
- redirect 需要在所有读路径上解析（`GraphRepository` 内统一处理，不能散落在 UI）。

## 我们拒绝了什么，为什么

| 备选 | 拒绝原因 |
|---|---|
| Yjs 承载节点/边 | 失去 SQL 与索引；`mergeNodes` 无法表达；迁移困难；Yjs 文档的 GC 与历史膨胀需要另行治理 |
| 纯 LWW 应用于集合（标签、边） | 并发添加两个标签会丢失其中一个（一个"最后写入"覆盖整个集合）。必须 set-union |
| 纯 set-union 应用于集合 | 删除永远无效（对端并回来）。必须 tombstone / delete-wins |
| 物理删除节点 | 破坏 redirect 链，历史边的 `src_id` 悬空；审计与撤销都不可能 |
| 关系类型自由字符串 | AI 会发明数百种 `rel`（见 ADR-0005） |

## 什么情况下应该重新审视

- 用户明确要求**实时多人共编同一张卡片**：正文接 Yjs/Loro，`body_crdt` 落 BLOB，`body_md` 降级为物化视图。
- 需要**离线多端强一致审阅流**：升级为版本向量（ADR-0003 的 expand 迁移）。
- 合并语义需要"拆分"（split）：在 redirect 之外增加 `node.split` 事件与 `node_lineage` 表，属独立 ADR。
