# GitHub 维护与分析记录

开始时间：2026-11-28。目标：Liubailu-code/tangram-notes（私有）。

## 来源与真实性

建立仓库之前，本地没有 Git 历史。下表记录的是现在导入已有代码的实际顺序，不是重建过去的精确版本。Issue 中的需求来自原开发讨论，创建时间属于本次整理；PR、提交、CI 和合并时间均以 GitHub 实际记录为准。原研究文档的日期是文档记载日期，不等同于 Git 提交日期。

不会回填提交时间、虚构 reviewer 或声称多位 agent 参与。自动化检查使用独立测试库与模拟服务；历史文档中的线上验收和本次 CI 需要分别解读。模型真实计费接口、真实飞书账号和现有生产部署不在 CI 中调用。

## 首批导入

| 批次 | 内容 | 主要验收 |
|---|---|---|
| 1 | 服务端：SQLite 事件投影、可靠收录、任务恢复、模型与飞书处理 | 隔离存储/HTTP、进程重启、飞书消息/菜单、处理/备份回归 |
| 2 | 工作台：知识树、收藏、未归类、多标签、拖动分栏及模型配置 | 类型检查、构建、真实浏览器拖拽/阅读/模型设置 |
| 3 | 运维：飞书与模型配置、备份/迁移、部署及诊断脚本 | 脚本语法、配置向导语法与已有服务端回归 |
| 4 | 研究、设计决策、维护规范及 GitHub 记录导出 | 文档路径、源代码清单、分析导出与 CI |

每批一个 Issue 和 PR；一个 PR 内按源代码、测试/自动化分别提交。CI 通过后合并，后续改动继续独立建 Issue/PR。导入先后是文件和模块边界，并不保证逐批恢复当年某次 UI 的中间版本。

## 供协作软件分析

执行根目录 scripts/export-github-records.mjs，读取真实 GitHub API。导出仓库元数据、标签、Issue/时间线、PR/文件/提交/评审/评论、提交检查与工作流运行/任务。空评审列表表示没有人评审，不能推断为已审批；缺少失败记录表示没有人为制造失败。

```sh
node scripts/export-github-records.mjs --repo Liubailu-code/tangram-notes
```

需要已登录的 GitHub CLI；可用 GH_BIN 指定 gh 可执行文件，GH_CONFIG_DIR 指定本机配置位置。导出目录默认 repository-records/，已被 Git 忽略。脚本只读 GitHub，不写评论，不重新触发 CI，不导出凭证。追加 --logs 可同时保留已结束运行的 CI 日志，包括真实失败与修复前后的检查；尚未结束的运行列入 pendingLogRuns。

这些初始样本主要覆盖单账号维护、PR 关联、跨提交文件变更及 CI。多作者并发、review request、冲突解决、驳回后修改等场景尚未自然发生，不应据此声称已有完整多 agent 协作数据。后续遇到真实问题时继续累计。

## 分析字段与边界

| 导出内容 | 关联字段与用途 |
|---|---|
| issues.json / issues/编号/timeline.json | number、state、labels、created_at、closed_at；时间线中的关联 PR、提交和关闭动作 |
| pull-requests/编号/pull.json | head.sha、base.sha、merge_commit_sha、merged_at；区分提出、当前版本与合并 |
| pull-requests/编号/commits.json、files.json | PR 内提交和文件差异；patch 缺失不能视为没有变化，大文件/二进制需另取内容 |
| reviews.json、review-comments.json、comments.json | 评审、行评论与普通讨论分开；空列表按原样保留 |
| commits.json | 默认分支历史；未合并分支的提交需要从对应 PR 中读取 |
| checks/提交SHA/ | 当前 PR head 及导出时主分支的检查/状态；更早检查可结合各次 workflow run 的 head_sha |
| workflow-runs.json、workflow-runs/运行ID/jobs.json | event、head_sha、conclusion、run_attempt、任务及步骤结果；push 和 PR 检查可能是不同运行 |
| workflow-runs/运行ID/logs.txt | --logs 时下载的已结束 CI 日志，可定位真实失败原因；默认不下载 |
| manifest.json | 生成时间、completed、资源清单和汇总；completed=false 说明导出中断 |

导出是逐项读取的时间快照，不是 GitHub 的原子事务；读取期间仍可能出现新提交或新的 CI 状态。分析时保留 generatedAt 与各记录本身时间。重复运行得到独立快照，不用本次读取时间替代事件原时间。

## 已产生的维护记录

- [服务端导入 PR #5](https://github.com/Liubailu-code/tangram-notes/pull/5)：两个提交、226 项隔离回归和实际 CI，已合并。
- [工作台导入 PR #7](https://github.com/Liubailu-code/tangram-notes/pull/7)：包含源码导入、构建修复、测试时序修复和最终通过的浏览器 CI，已合并。
- [构建问题 #6](https://github.com/Liubailu-code/tangram-notes/issues/6)：保留入口问题、CI 暴露的静态路径冲突及修复说明，随 PR #7 关闭。

后续批次及最新状态请读取仓库 Issues、Pull requests、Actions 或重新导出，避免把本页静态记录当成实时状态。

- [运维导入 PR #8](https://github.com/Liubailu-code/tangram-notes/pull/8)：Windows 服务端、浏览器和 Linux 运维/处理合约均已通过，使用 merge commit 合并。

导出工具已在本仓库完成两次真实读取：preflight 为工作台 PR 期间快照，workspace-complete 为前两批合并后快照（包含 CI 日志）。这些本机输出不随 Git 提交。
