# Note Agent 部署与联调

部署入口有两条路线：Lite 使用 `deploy/compose.lite.yml` 接入已有思源或本地
Markdown Vault；Full 使用仓库根目录 `docker-compose.yml`（也可通过
`deploy/compose.full.yml` 引用）运行隔离的 PostgreSQL/Redis/思源栈。思源负责笔记浏览与编辑，Agent 负责异步收录。服务使用 `data/` 下各自的持久化目录；不会自动导入已有笔记。

Lite 首次启动：运行 `scripts/setup.sh lite`，设置 `NOTE_SINK=markdown_vault` 与
`MARKDOWN_VAULT_HOST_PATH`，然后执行 `docker compose -f deploy/compose.lite.yml up -d`。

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

1. 在 Linux 主机安装 Docker Engine 28+ 与 Compose v2。普通收录可只启动核心栈；若开启全部可选服务，尤其 CPU 转写，预留额外内存和磁盘。
2. 按 `.env.example` 配置 `.env`，设为权限 `0600`。每个密钥分别用 `openssl rand -hex 32` 生成；不要复用，也不要将文件提交。设置 `PUID` / `PGID` 为运行数据目录的用户和组。
3. 创建 `data/siyuan/workspace`、`data/{postgres,redis}`；开启 IM 时再建 `data/astrbot/plugins`、`data/napcat/{qq,config}`。按 `PUID:PGID` 设置思源、NapCat 目录属主。PostgreSQL 和 Redis 按各自镜像的入口脚本管理目录权限。
4. 运行 `docker compose config --quiet`，再运行 `docker compose up -d postgres redis siyuan local-ingress`。通过 `ssh -L 6806:127.0.0.1:6806 user@server` 访问思源，输入锁屏密码，创建并打开独立收件箱笔记本。在「设置 → 关于」取得 API Token，调用 `POST /api/notebook/lsNotebooks`（请求头 `Authorization: Token …`），回填 `SIYUAN_API_TOKEN` 和 `SIYUAN_DEFAULT_NOTEBOOK_ID`。
5. 运行 `docker compose up -d --build agent-api agent-worker`，再查看 `docker compose ps` 与 `docker compose logs agent-api agent-worker`。需要视频处理时，将 `MEDIA_ENABLED=1` 并运行 `docker compose --profile media up -d --build agent-worker media`。

首次转写会下载 Whisper 模型，缓存在命名卷 `media_models`；默认 CPU INT8 small。视频目前支持 B 站公开单视频及 `b23.tv` 分享链接，有字幕时优先用字幕，否则转写音轨。时长未知、直播或超过上限时不下载；不可获取时只保存链接并标注。暂不处理视频关键帧、付费视频或私有链接。开启 LLM/VLM 后，相关文本或截图会发送到配置的 HTTPS 供应商；全部留空仍能保存内容。

## IM 与 HTTPS

- 飞书或企业微信：执行 `docker compose --profile im up -d astrbot`，通过 SSH 转发 6185 登录并改密。在 AstrBot 添加飞书长连接或企微自建应用，启用自带的收录插件。将允许收录的账号配置为 `适配器实例ID:平台发送者ID` 的逗号分隔列表，同时设置独立的 `GATEWAY_API_TOKEN` 和 `ASTRBOT_CALLBACK_TOKEN`，再执行 `docker compose --profile im up -d astrbot agent-api agent-worker` 应用修改。只收录白名单私聊中的截图、B 站链接和 `收录 内容`；不会主动抓取消息里的图片 URL，只接受已由 AstrBot 保存到临时目录的附件。
- 若未预填白名单，插件启动日志会输出一次性六位配对码；私聊发送 `/bind <配对码>` 后即可启用直收。每次成功收录后可用 `/status` 查看标题和目录，`/move 目录` 发起原位移动。
- QQ（可选）：蓝图中的 `mlikiowa/napcat-docker` 目前无法从 [Docker Hub](https://hub.docker.com/r/mlikiowa/napcat-docker) 拉取。本栈不自动使用第三方镜像；先取得并审查兼容的 NapCat 镜像，预拉取后用 `NAPCAT_IMAGE` 指定固定版本或摘要，也可将审查过的本地构建标记为 `note-agent-napcat:local`。再运行 `docker compose --profile im --profile qq up -d astrbot napcat`。通过 SSH 转发 6099 查阅 NapCat WebUI 并扫码。AstrBot 设置 OneBot v11 反向 WS 的 6199 端口，在 NapCat 指向 `ws://astrbot:6199/ws` 并使用一致的随机连接 Token。不要对公网代理 6099 或 6199。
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

图片素材不再写入 PostgreSQL：API/Worker 共享本地 spool，按 `ASSET_TTL_SECONDS` 清理；数据库只保存哈希和任务元数据。使用 `pg_dump` 备份任务库，并在维护窗口备份一致的 spool、思源 workspace 和需要的 IM 数据；恢复应在独立目录演练。停止服务用 `docker compose down`，不要加 `-v` 以免删除命名卷。
