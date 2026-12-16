# Note Agent 部署与联调

首次部署 [Docker Lite](../README.md#方式二docker-lite轻量容器) 时，先执行 `bash scripts/setup.sh lite`，
再运行 `docker compose up -d`。Lite 使用 SQLite 和本地 Markdown 笔记库。也可以选择
[免 Docker 本机运行](../README.md#方式一本机直接运行免-docker推荐)。

本手册主要介绍 Full：用 `docker compose -f deploy/compose.full.yml` 运行隔离的
PostgreSQL、Redis 和思源栈。以下命令从仓库根目录执行。已有 Full 部署升级时，同样使用此入口；
默认项目名仍是 `note-agent-stack`，数据目录和命名卷不变。

两种容器部署都用宿主机 `.env` 中的 `INTERNAL_API_TOKEN` 解锁控制台，配置只读。
修改宿主机 `.env` 后，请重新执行对应的 Compose 启动命令，以便服务加载新配置。

Lite 也可连接已有思源：在 `.env` 设置 `NOTE_SINK=siyuan`、可从容器访问的
`SIYUAN_BASE_URL`、`SIYUAN_API_TOKEN` 与 `SIYUAN_DEFAULT_NOTEBOOK_ID`，
再运行 `docker compose up -d`。容器内的 `127.0.0.1` 指向容器自身。

## 服务边界

| 网络 | 服务 | 说明 |
| --- | --- | --- |
| `im_bus_net` | NapCat、AstrBot | OneBot v11 反向 WS，6199 不映射到宿主机 |
| `agent_rpc_net` | AstrBot、API、Worker | 8000 收录、8129 回执；回执监听不对宿主机发布 |
| `data_net` | API、Worker、PostgreSQL、Redis、思源 | API 无公网出站；数据库和 Redis 均不发布端口 |
| `media_rpc_net` | Worker、Media | 视频处理不持有思源、数据库或模型供应商密钥 |
| `api_ingress_net`、`siyuan_ingress_net` | 本地入口代理分别连接 API 与思源 | 宿主机由代理发布 8000 和 6806，均仅监听回环 |
| 独立出网网络 | NapCat、AstrBot、Worker、Media 各自一张 | 不通过共享出网网段串联服务；思源默认无出网 |

业务和入口连接使用 Docker 内部桥接网络；代理另使用无其他容器的 `local_edge_net` 发布回环端口，不挂数据网络。桥接隔离不是单向 ACL；同网段容器可互相发起连接，AstrBot 和本地入口代理是需要信任的跨网关服务。宿主机防火墙还应禁止公网访问容器原生端口，限制容器访问管理内网、云元数据和宿主机服务。不要挂载 Docker socket，不要安装未经审查的 AstrBot 插件。NapCat 使用非官方 QQ 协议，默认不启动。

## 首次启动

1. 在 Linux 主机安装 Docker Engine 28+ 与 Compose v2.20.0 或更新版本。普通收录可只启动核心栈；若开启全部可选服务，尤其 CPU 转写，预留额外内存和磁盘。
2. 在仓库根目录运行 `bash scripts/setup.sh full`（Windows 使用 `pwsh -File scripts/setup.ps1 -Route full`）。脚本会打印下一步的启动命令，需手动执行。如果已有本机或 Lite 的 `.env`，请对照 [Full 模板](../.env.full.example) 核对笔记后端和服务地址。Linux 上将 `.env` 权限设为 `0600`，并设置 `PUID` / `PGID` 为运行数据目录的用户和组。密钥不要复用或提交。
3. 初始化脚本会创建数据目录。Linux 上，脚本按 `PUID:PGID` 设置思源与 NapCat 的挂载目录属主，不会递归改写已有数据；若没有权限，会提示需要执行的命令。PostgreSQL 和 Redis 按各自镜像的入口脚本管理目录权限。
4. 若使用 [外部思源或 Markdown](#full-笔记后端)，请按对应说明启动。默认的内置思源需先运行 `docker compose -f deploy/compose.full.yml up -d postgres redis siyuan local-ingress`。通过 `ssh -L 6806:127.0.0.1:6806 user@server` 转发端口，打开 [思源](http://127.0.0.1:6806/)，输入 `SIYUAN_ACCESS_AUTH_CODE`，创建并打开独立收件箱笔记本。在「设置 → 关于」取得 API Token，调用 `POST /api/notebook/lsNotebooks`（请求头 `Authorization: Token …`），回填 `SIYUAN_API_TOKEN` 和 `SIYUAN_DEFAULT_NOTEBOOK_ID`。
5. 内置思源配置完成后，再次运行 `bash scripts/setup.sh full`，按提示执行 `docker compose -f deploy/compose.full.yml up -d --build local-ingress agent-worker siyuan`。这会同时启动 Worker 依赖的 API。查看 `docker compose -f deploy/compose.full.yml ps` 与 `docker compose -f deploy/compose.full.yml logs agent-api agent-worker` 核对状态。

需要视频处理时，设置 `MEDIA_ENABLED=1` 并运行 `docker compose -f deploy/compose.full.yml --profile media up -d --build agent-api agent-worker media`。修改 AI、语音或回执配置后也请同时更新 API 和 Worker。控制台从 API 读取配置状态，Worker 持有实际服务密钥。

首次转写会下载 Whisper 模型，缓存在命名卷 `media_models`；默认 CPU INT8 small。视频目前支持 B 站公开单视频及 `b23.tv` 分享链接，有字幕时优先用字幕，否则转写音轨。时长未知、直播或超过上限时不下载；不可获取时只保存链接并标注。暂不处理视频关键帧、付费视频或私有链接。开启 LLM/VLM 后，相关文本或截图会发送到配置的 HTTPS 供应商；全部留空仍能保存内容。

## Full 笔记后端

- **内置思源（默认）**：按上述流程启动。初始化脚本生成的是 `SIYUAN_ACCESS_AUTH_CODE`（解锁码）；`SIYUAN_API_TOKEN` 必须从思源设置中取得。
- **外部思源**：保留 `NOTE_SINK=siyuan`，将 `SIYUAN_BASE_URL` 设为容器可访问的 HTTPS 地址，并配置外部实例的 API Token 和目标笔记本 ID。
- **Markdown**：设置 `NOTE_SINK=markdown_vault`。笔记持久化到 [Docker 命名卷](https://docs.docker.com/engine/storage/volumes/) `full_vault`（默认实际名称为 `note-agent-stack_full_vault`）。Worker 将卷挂载到 `/notes`，API 不挂载该卷。备份时须包含该卷，不要使用 `down -v`。

使用外部思源或 Markdown 时，指定以下服务即可不启动内置思源（已运行的思源容器不会自动停止）：

```bash
docker compose -f deploy/compose.full.yml up -d --build local-ingress agent-worker
```

更换后端前先处理完队列；已有笔记不会迁移，旧任务的归档路径仍指向原后端。若 Full 启动日志出现 `invalid_configuration`，按照 `issues` 中的字段和错误码检查 `.env`。修正后重新运行该部署的启动命令。

## IM 与 HTTPS

- 飞书或企业微信：执行 `docker compose -f deploy/compose.full.yml --profile im up -d astrbot`，通过 SSH 转发 6185 登录并改密。在 AstrBot 添加飞书长连接或企微自建应用，启用自带的收录插件。将允许收录的账号配置为 `适配器实例ID:平台发送者ID` 的逗号分隔列表，同时设置独立的 `GATEWAY_API_TOKEN` 和 `ASTRBOT_CALLBACK_TOKEN`，再执行 `docker compose -f deploy/compose.full.yml --profile im up -d astrbot agent-api agent-worker` 应用修改。默认直接收录白名单私聊中的文字、截图、B 站链接和语音。若设置 `ASTRBOT_DIRECT_CAPTURE=0`，普通文字需使用 `收录 内容`，截图、语音和 B 站链接仍可直接发送。插件只读取 AstrBot 已保存到临时目录的附件。
- 若未预填白名单，插件启动日志会输出一次性六位配对码；私聊发送 `/bind <配对码>` 后即可启用直收。发送 `/status` 可查看本会话最近一次收录的状态和目录。多图批次可用 `/split` 或 `/merge` 纠正分组。移动一篇用 `/move /目录`，多篇时需带上序号，如 `/move 2 /目录`。
- QQ（可选）：蓝图中的 `mlikiowa/napcat-docker` 目前无法从 [Docker Hub](https://hub.docker.com/r/mlikiowa/napcat-docker) 拉取。本栈不自动使用第三方镜像；先取得并审查兼容的 NapCat 镜像，预拉取后用 `NAPCAT_IMAGE` 指定固定版本或摘要，也可将审查过的本地构建标记为 `note-agent-napcat:local`。再运行 `docker compose -f deploy/compose.full.yml --profile im --profile qq up -d astrbot napcat`。通过 SSH 转发 6099 查阅 NapCat WebUI 并扫码。AstrBot 设置 OneBot v11 反向 WS 的 6199 端口，在 NapCat 指向 `ws://astrbot:6199/ws` 并使用一致的随机连接 Token。不要对公网代理 6099 或 6199。
- 手机快捷指令：可按 [Nginx 样例](../deploy/nginx/note-agent.conf.example) 仅发布 HTTPS 的 `POST /api/v1/ingest`，并限制来源速率、请求体和连接时间；管理台默认走 SSH/VPN。企微启用 [AstrBot 统一 Webhook](https://docs.astrbot.app/en/use/unified-webhook.html)，只将平台生成的回调路径转发到 6185，不代理 AstrBot 管理台或插件回执端口。

## 验收与维护

```bash
curl --fail-with-body http://127.0.0.1:8000/healthz
curl --fail-with-body http://127.0.0.1:8000/api/v1/ingest \
  -H "X-Internal-Token: $INTERNAL_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"Note Agent deployment smoke test"}'
curl --fail-with-body http://127.0.0.1:8000/api/v1/jobs/JOB_ID \
  -H "X-Internal-Token: $INTERNAL_API_TOKEN"
```

`INTERNAL_API_TOKEN` 由部署者从密钥存储载入当前终端；不要在共享终端或日志中打印。收录返回 HTTP 202 和任务 ID。同一目标、文本、视频地址及图片内容的重复提交返回原 ID；`images` 用 Base64 传入 JPEG/PNG/WebP，最多三张、解码后合计 5 MiB；`url` 只用于支持的视频，普通网页链接放在 `text`。

任务状态为 `queued → running → succeeded/failed`。PostgreSQL 提交是接收凭据，Redis 仅加速轮询；Worker 重启后认领过期租约。可重试错误最多三次；异步 IM 回执最多五次。用每个平台的私聊发送截图和视频链接，核对受理回执、最终回执、`/Inbox` 文档及本地化截图。不要用真实工作内容做首次测试。

### 数据库升级

SQLite 与 PostgreSQL 都在启动时按编号应用迁移，并在 `schema_migrations` 中记录版本。升级前停止旧版 Agent 并备份数据库与 spool，再启动新版；不要让旧版 Worker 与新版共用 spool。不要使用 `down -v`，以免删除命名卷。

Full 使用 `pg_dump` 备份任务库。Lite 在停止服务后备份 SQLite 文件与同目录的 WAL 文件（若仍存在）。在同一维护窗口备份 spool、实际笔记后端（思源 workspace 或 `full_vault`）和所需 IM 数据，恢复先在独立目录演练。

### 素材清理

Lite 与 Full 的 Worker 定期核对素材目录和数据库索引。未被保护的文件按 `ASSET_TTL_SECONDS` 过期，默认 48 小时。排队中、运行中以及仍在 48 小时拆合窗口内的多图任务所需素材会保留。清理不会删除笔记或任务记录。

失败任务缺少原始附件时，请从同一入口重新提交相同文本、链接和原始附件，保持顺序及回执目标一致。确认返回原任务 ID 后，在控制台手动重试。已归档的任务不会因此重复写入。多图分组、历史版本和备份范围见[架构与数据流](architecture.md)。
