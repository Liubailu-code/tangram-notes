# Tangram Notes 架构与数据流

Tangram Notes 先把收录请求写入任务库，再由后台 Worker 整理并写入笔记库。HTTP 202 表示已受理。任务变为 `succeeded` 后，才能从结果中取得归档位置。一个任务可以产生多篇笔记。

```mermaid
flowchart TD
    Browser["浏览器控制台"] -->|快速收录 / 历史 / 纠错| API["FastAPI"]
    Client["快捷指令 / Webhook"] -->|ingest| API
    IM["私聊渠道 · 可选 NapCat"] --> Bot["AstrBot 插件"]
    Bot -->|ingest / 查询 / 纠错| API
    API -->|保存素材| Spool["附件暂存区 spool"]
    API -->|提交事务 / 查询状态| DB[("SQLite 或 PostgreSQL")]
    API -.->|唤醒| Bus["进程内事件或 Redis"]
    Bus -.-> Worker["Worker"]
    DB <-->|认领任务 / 保存分组和结果| Worker
    Spool -->|按摘要读取| Worker
    Worker --> Core["拆合与内容整理"]
    Core <-->|可选| Model["文本模型 / 视觉模型"]
    Core <-->|可选| Media["网页剪藏 / 视频字幕 / 语音转写"]
    Core --> Sink["笔记写入适配器"]
    Sink --> Files["Markdown / 思源"]
    Sink --> Extra["Lite 可选 Joplin / Memos"]
    Worker -.->|异步结果回执| Bot
```

## 三种运行方式

| | 本机 | Docker Lite | Docker Full |
| --- | --- | --- | --- |
| 启动入口 | [run_local.py](../scripts/run_local.py) | [docker-compose.yml](../docker-compose.yml) | [deploy/compose.full.yml](../deploy/compose.full.yml) 引入 [完整定义](../docker-compose.full.yml) |
| 服务 | [Lite 应用](../agent/app/entrypoints/lite_app.py) 内运行 API 与一个 Worker | 同一本地应用，单容器 | 入口代理、[API](../agent/app/main.py)、[Worker](../agent/app/worker.py) 独立运行 |
| 队列 | SQLite WAL 与进程内事件 | 同左 | PostgreSQL 保存任务，Redis 加速唤醒 |
| 默认数据位置 | `data/agent-lite/` 下的 SQLite 和 `spool/` | 宿主机 `data/agent-lite/` 挂到 `/data` | `data/postgres/` 与 API、Worker 共享的 `agent_spool` 卷 |
| 笔记后端 | Markdown、思源、Joplin、Memos | 同左。Markdown 宿主机目录挂到 `/notes` | 思源或 Markdown。仅 Worker 挂载 `full_vault` 到 `/notes` |
| 配置 | [配置向导](../scripts/configure.py) 或控制台保存 | 宿主机 `.env`，在控制台只读 | 宿主机 `.env`，在控制台只读 |
| 语音和视频 | 云端语音、视频链接 | 同左 | 另支持独立的本地语音和 B 站视频处理服务 |

本机默认监听 `127.0.0.1:8000`。使用 [快速开始](../README.md#快速开始) 选择运行方式。Full 的进程依赖、网络、卷和可选服务见[部署手册](note-agent-stack.md)。

## 一条收录怎样变成笔记

1. **接收与校验**　[控制台](../agent/app/web/) 调用 `POST /api/v1/admin/capture`。外部客户端和 [AstrBot 插件](../integrations/astrbot_plugin_note_capture/main.py) 调用 `POST /api/v1/ingest`。两条路径共用 [contracts.py](../agent/app/contracts.py) 的请求大小、格式和内容校验。单次最多 20,000 字符、3 张图且图片解码后合计不超过 5 MiB，或一条不超过 5 MiB 的语音。语音可附文字，不能同时附图或视频。
2. **去重与聚合**　规范化文本、视频链接、回执目标和有序附件摘要共同生成请求摘要。相同请求返回原任务 ID。[私聊聚合](../agent/app/core/aggregator.py) 从图片开始，同一会话后续文字或图片可追加到等待中的批次。静默 6 秒后处理，最长等待 20 秒，单批最多 9 张图、20,000 字符。控制台和个人 HTTP 收录不等待此窗口。
3. **持久化与调度**　[SQLite 存储](../agent/app/stores/sqlite_store.py) 和 [PostgreSQL 适配器](../agent/app/stores/postgres_store.py)（底层为 [store.py](../agent/app/store.py)）将原文与附件引用写入数据库。原始附件由 [AssetSpool](../agent/app/stores/base.py) 按内容摘要落盘。数据库提交后唤醒 Worker，唤醒信号丢失时仍可轮询取出任务。
4. **拆分与检查点**　[编排器](../agent/app/core/orchestrator.py) 为多图任务创建分组计划。具备视觉和文本模型时可按主题推断分组，[分组校验](../agent/app/core/splitter.py) 要求每张图恰好出现一次。信息不足或用户明确要求合并时保留为一篇。计划及每篇的写入结果持久化，重试可以跳过已完成的部分。
5. **提取与整理**　[processing.py](../agent/app/processing.py) 调用[内容提取器](../agent/app/extractors/)和[模型客户端](../agent/app/ai/client.py)。设置 `WEB_CLIPPER_ENABLED=1` 可尝试剪藏正文里的 HTTPS 链接。`LLM_*` 和 `VLM_*` 可分别覆盖 `AI_*` 的对应字段。[整理器](../agent/app/core/organizer.py) 限制可用目录和标签，归档目录未知或分类置信度低时回到 `Inbox`。未开启 AI 也能保存原文、截图和视频链接。语音需要成功转写才能归档。
6. **写入与回执**　[写入适配器](../agent/app/sinks/factory.py) 用收录标识查找已写入的笔记，并将标题、路径、标签和文档标识回写任务库。普通查询用 `GET /api/v1/jobs/{job_id}`。有回执目标时，Worker 另行向插件的 `/note-capture/result` 投递结果，最多尝试 5 次。插件在进程内按任务 ID 和结果状态去重。

## 查历史与纠错

| 数据 | 存放位置与用途 |
| --- | --- |
| 收录批次 | SQLite 的 `capture_batches` 或 PostgreSQL 的 `capture_jobs` 保存原文、状态、尝试次数、租约和归档结果。追加到同批次的请求摘要见 `capture_receipts`。 |
| 多图分组 | `capture_notes` 保存分组和每篇的处理进度。`active_revision` 指向当前版本，拆合成功后切换版本，原笔记仍保留在笔记库里。 |
| 附件与索引 | `capture_assets` 对应暂存区。Markdown 已归档图片在库内 `assets/`，与暂存区分开。库内 `.note-agent/index.sqlite3` 用于笔记定位及相关内容检索。 |
| 版本管理 | [迁移逻辑](../agent/app/stores/migrations.py) 在启动时按编号执行，`schema_migrations` 保存数据库版本。 |

控制台使用 [历史查询](../agent/app/stores/history.py) 接口 `POST /api/v1/admin/history`。任务队列按批次统计，处理中包含排队和运行两种状态。归档笔记按已成功任务的当前版本逐篇列出。可在全部历史中按标题、路径、标识、标签检索，任务还支持搜索错误码。检索范围不含笔记正文和原始输入，也不会扫描笔记库里手工创建的文档。默认每页 50 条，最多 100 条。

任务详情可对创建未满 48 小时、已成功且不含视频的多图批次发起拆分或合并。Markdown 和思源支持将指定篇目移动到已有目录。Markdown 移动后会按新目录深度重算应用生成的截图链接。移动或拆合失败时，可查看任务的 `control_error`，原归档记录仍然可用。

## 配置、恢复与维护

- **配置变更**　本机保存前先校验并构建新配置，成功写入配置文件后再切换。正在处理的批次继续用原笔记后端与模型，后续认领的任务使用新配置。切换后端或笔记库前应先处理完队列，已有笔记和历史路径不会自动迁移。容器修改配置后需重新执行对应的 Compose 启动命令。
- **任务中断**　状态通常为 `queued → running → succeeded / failed`。一次自动处理周期最多尝试 3 次。Lite 正常关闭时释放当前任务，进程异常退出后按 31 分钟租约恢复。失败任务可在控制台修正配置后手动重试。
- **附件过期**　暂存区默认保留 48 小时，保护排队中、处理中和仍可拆合所需的素材。失败任务缺件时，按原请求重新提交相同内容和附件，确认返回同一任务 ID，再手动重试。私聊合并批次需分别补齐缺失的原消息。重交已成功的请求不会重复归档。
- **备份与诊断**　请同时备份任务库、暂存区、笔记库与必要配置。详见[数据库升级](note-agent-stack.md#数据库升级)。`GET /healthz` 检查服务基础状态，控制台的连接检查在 Lite 检查目标笔记后端，在 Full 检查 PostgreSQL。可用一条无敏感内容的收录验证完整链路。
- **接入与数据流向**　本机免密仅适用于本机控制台。外部个人收录使用 `INTERNAL_API_TOKEN`，机器人收录使用独立的 `GATEWAY_API_TOKEN`，结果回执另用 `ASTRBOT_CALLBACK_TOKEN`。配置远程模型会向所选服务发送相关文本、目录标签、截图或音频。Full 的视频与本地语音分别由 [media.py](../agent/app/media.py) 中的两个应用提供，见[语音说明](integrations/voice.md)。
