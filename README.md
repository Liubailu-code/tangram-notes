<div align="center">

# Tangram Notes（Note Agent Stack）

**面向短视频与信息流时代的低摩擦碎片化知识自动收录系统**

*发给常用聊天软件，或点一下快捷指令 —— 剩下的去重、转存、转写、识图、摘要与归档，全部自动完成。*

[![CI](https://github.com/Liubailu-code/tangram-notes/actions/workflows/ci.yml/badge.svg)](https://github.com/Liubailu-code/tangram-notes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)](agent/requirements.txt)
[![Docker Compose](https://img.shields.io/badge/Docker%20Compose-v2-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![SiYuan Note](https://img.shields.io/badge/Sink-SiYuan%20Note-D23F31)](https://b3log.org/siyuan/)

[项目初衷](#为什么做这个项目) · [核心特性](#核心特性) · [系统架构](#系统架构) · [快速开始](#快速开始) · [使用方式](#使用方式) · [配置说明](#环境变量配置) · [部署手册](docs/note-agent-stack.md)

</div>

---

## 双路线部署

当前版本由一套共享处理内核和两条可替换部署路线组成：

| 路线 | 适用场景 | 启动命令 |
| --- | --- | --- |
| Lite BYO-Notes | 已有思源、Joplin、Memos、Obsidian、Logseq 或本地 Markdown 库 | `docker compose -f deploy/compose.lite.yml up -d` |
| Full Self-Hosted | 需要 PostgreSQL/Redis/思源隔离全栈 | `docker compose -f deploy/compose.full.yml up -d` |

Lite 使用 SQLite WAL 保存元数据，图片进入带 TTL 清理的本地 spool；
Markdown Sink 写入 Obsidian/Logseq 兼容的 Frontmatter 和 FTS5 索引。可先运行
`scripts/setup.sh lite`（Windows 使用 `scripts/setup.ps1 -Route lite`）生成独立密钥。
全新部署也可以直接复制 `.env.lite.example`，启动后打开控制台的“快速测试收录”
面板，用文字或截图在不接入 IM 的情况下验证完整流水线。

Lite 和 Full 的私聊截图收录都使用持久化批次。同一会话连发的截图和补充文字会合并，
静默 6 秒后开始处理，最长等 20 秒，每批最多 9 张图；附加消息共用同一个任务 ID 和完成回执。
普通 HTTP 收录、独立视频和没有待处理截图的纯文本不等待。

启用模型后（推荐只配置 `AI_BASE_URL`、`AI_API_KEY`、`AI_MODEL`），整理器会输出结构化标题、目录、标签、摘要和 Markdown 正文，并根据
目标 Sink 的已有目录/标签约束结果；低置信度内容回退到 `Inbox`。AstrBot 私聊中
可用 `/status` 查看最近任务；用 `/move /目录` 移动单篇，或用 `/move 2 /目录` 移动批次中的第 2 篇。
目标目录需事先存在；移动失败时原收录仍保留，可在 `/status` 查看原因。
同时配置 LLM 和 VLM 后，多图收录会按明显不同的主题拆成独立笔记；没有可靠分组结果、
附言明确要求合并或含视频时仍保留一篇。完成后，可对近 48 小时内、原图尚在的多图批次发送
`/split`（逐图拆分）或 `/merge`（整批合并）。操作生成新版，不覆盖旧笔记或同步其中的手工编辑；
只有新版全部写入后，`/status` 才会切换。失败时仍显示原归档，已经写出的新版副本可能留在笔记库。
部署后可打开 [本地控制台](http://127.0.0.1:8000/console)，用 `INTERNAL_API_TOKEN` 解锁。
可筛选收录状态、查看分组与失败原因、重试失败任务。Lite 检查已配置的笔记后端，
Full 检查 PostgreSQL。修改配置仍通过环境变量；控制台不保存或修改令牌。
公网反代样例只开放收录接口，控制台保留在本地或经 SSH/VPN 访问。

### Lite 接入 Joplin

1. 在 Joplin Desktop 的 Web Clipper 设置中启用服务，记录显示的端口与授权令牌。
2. 设置 `NOTE_SINK=joplin`、`JOPLIN_API_TOKEN` 和 `JOPLIN_NOTEBOOK_ID`。笔记本 ID 使用 [Joplin Data API 的笔记本列表](https://joplinapp.org/help/api/references/rest_api/#get-folders) 返回的 32 位十六进制 ID，不是名称。
3. 在与 Joplin 同一台机器运行 Lite 时，`JOPLIN_BASE_URL` 默认是 `http://127.0.0.1:41184`。容器里的回环地址指向容器自身；若 Web Clipper 只监听宿主回环，直接在宿主运行 Lite（安装 `agent/requirements.txt` 后，在 `agent` 目录执行 `python -m uvicorn app.entrypoints.lite_app:app --host 127.0.0.1 --port 8000`），或配置受限的 HTTPS 转发。不要把 Web Clipper 暴露到公网；转发日志也不要保留查询参数。
4. 启动后在本地控制台检查后端，再发一条带截图的测试收录。检查会验证令牌和目标笔记本，不会写入测试笔记。

Joplin 归档固定写入上述笔记本；截图作为原生附件。任务重试不会覆盖用户已编辑的笔记。当前不支持 Joplin 的 `/move`、原生标签或关联笔记搜索。已经完成的收录不会因切换后端而迁移；切换前先处理完待归档任务。

### Lite 接入 Memos

1. 在 Memos 26.11.3 中为收录账号创建独立的[个人访问令牌](https://usememos.com/docs/integrations/api-access)。
2. 设置 `NOTE_SINK=memos`、`MEMOS_API_TOKEN` 和 `MEMOS_BASE_URL`。地址填实例根地址，不加 `/api`；非回环地址必须使用 HTTPS。从容器部署时，填容器能访问的 HTTPS 地址。旧版 `/api/v1` 和 Blinko 不在支持范围内。
3. 启动后在本地控制台检查后端，再发一条带截图的测试收录。检查只验证令牌，不写入内容。

条目以 `PRIVATE` 创建，不加入共享空间；截图作为原生附件，整理出的标签写为 `#标签`。重试不会覆盖已写入的条目。当前不支持 `/move` 或关联笔记搜索。若附件上传后条目未能创建，重试会复用这些附件；放弃任务后可能需要在 Memos 中清理未关联附件。

## 为什么做这个项目

在短视频与信息流时代，高价值的知识越来越碎片化——刷到一条惊艳的 Prompt、一个实用的开源项目、一段干货满满的讲解视频，或是一张值得复盘的观点长图。大多数时候，我们习惯顺手截张图、点个收藏，结果它们便悄无声息地沉睡在手机相册与各个 App 的收藏夹深处，再也没被翻开过。

与此同时，传统笔记软件高昂的**手动整理与维护成本**，往往是阻碍知识沉淀的最大门槛：切换应用、新建文档、上传截图、摘抄文字、补充摘要、归类整理……哪怕只是保存一条灵感，也会频繁打断当下的节奏。

**Tangram Notes（Note Agent Stack）** 就是为了消除这种阻力而生：

- **零学习成本的收集体验**：你不需要改变日常使用习惯，也不必亲自维护零散笔记。
- **多接口统一入口**：无论是打开平时就在用的聊天软件（飞书、企业微信，或可选 QQ），还是轻点手机快捷指令，只要把文字、截图或 B 站链接直接发出去即可。
- **全自动整理与沉淀**：后台异步流水线会自动完成幂等去重、图片规范化转存、B 站字幕提取 / 本地语音转写、可选 AI 识图与中文摘要，最终以清晰的结构写入你自托管的**思源笔记（SiYuan）**，并发回处理结果回执——真正做到 **「发出去，就整理好了」**。

---

## 核心特性

### 1. 多入口低摩擦收录
- **聊天软件私聊收录**（基于 [AstrBot](https://github.com/AstrBotDevs/AstrBot) 插件，支持配对码绑定后直收，也可继续使用白名单）：
  - 支持 **飞书长连接**、**企业微信自建应用**，以及可选的 **QQ（OneBot v11 / NapCat）**。
  - 发送截图、B 站视频链接，或以 `收录 内容` / `/收录 内容` 开头发送任意文字，即可直接触发收录。
  - 实时反馈受理/去重状态，后台落库后异步推送完成回执。
- **HTTPS API / 手机快捷指令**：
  - 提供简洁的 `POST /api/v1/ingest` 接口，可搭配 iOS 快捷指令、Android 自动化工具或浏览器脚本一键推送文本、截图和视频链接。
  - 附带生产级 [Nginx 反向代理样例](deploy/nginx/note-agent.conf.example)，仅暴露收录端点并带速率与请求体限制。

### 2. 可靠的异步处理与幂等去重
- **事务持久化**：`FastAPI` 接收请求后直接写入 `PostgreSQL` 并基于目标、文本、视频地址与图片内容生成 SHA-256 摘要，重复提交幂等返回原任务 ID，不产生重复笔记。
- **容错队列**：`Redis` 用于低延迟唤醒 Worker；即使 Redis 意外停止或重启，API 依然可正常接收请求，Worker 自动降级为数据库轮询并支持租约过期恢复与失败重试。
- **确定性落库**：基于任务 ID 推导固定的思源文档路径与文档 ID，防止网络抖动重试导致重复建页。

### 3. 可选媒体处理与 AI 增强（零配置也能用）
- **B 站视频解析（`--profile media`）**：支持 B 站公开单视频及 `b23.tv` 分享短链；优先抓取公开字幕（中文/英文），无字幕时下载音轨并在本地使用 `faster-whisper`（CPU INT8）转写。
- **截图理解（可选 VLM）**：规范化压缩并上传截图至思源本地资源库（防外链失效）；配置任意 OpenAI 兼容 HTTPS 视觉模型后，自动识别图片中的文字与关键信息。
- **智能摘要（可选 LLM）**：配置任意 OpenAI 兼容 HTTPS 文本模型后，汇总原文、字幕/转写与识图结果生成中文要点摘要。
- **优雅降级**：所有 AI 与视频转写能力均完全可选；即使全部留空，核心栈仍可稳定保存原始文本、链接与本地化截图。

### 4. 默认安全与网络分段隔离
- **最小权限容器**：核心 API、Worker、Media 与本地入口代理均启用 `cap_drop: [ALL]`、`no-new-privileges`、只读根文件系统及独立内存/进程限额。
- **多层 Docker 网络隔离**：IM 总线、Agent RPC、数据层、媒体 RPC 与出网通道分网部署；数据库与 Redis 不向宿主机暴露端口；API 容器无公网出站；思源与管理面板默认仅监听宿主机 `127.0.0.1`（通过 SSH 隧道或 VPN 访问）。
- **令牌与边界防护**：个人入口令牌（`INTERNAL_API_TOKEN`）与 IM 网关令牌（`GATEWAY_API_TOKEN`）强制独立且至少 32 位；媒体服务内建域名白名单隧道与公网 IP 校验，防范 SSRF；图片处理内建像素上限与解压炸弹防护。

---

## 系统架构

```mermaid
flowchart LR
    subgraph Sources["多端收录入口"]
        Shortcut["手机快捷指令 / Webhook"]
        IM["常用聊天软件<br/>飞书 / 企业微信 / QQ"]
    end

    subgraph Edge["接入与网关层"]
        Ingress["HTTPS 反向代理 / local-ingress"]
        AstrBot["AstrBot + Note Capture 插件<br/>(可选 --profile im / qq)"]
    end

    subgraph Core["核心收录服务"]
        API["agent-api (FastAPI)<br/>鉴权 · 校验 · 去重"]
        PG[("PostgreSQL<br/>任务持久化 · 租约")]
        Redis[("Redis<br/>低延迟唤醒")]
        Worker["agent-worker<br/>异步处理 · 重试 · 回执"]
    end

    subgraph Optional["可选增强服务"]
        Media["media 服务 (--profile media)<br/>yt-dlp + faster-whisper"]
        AI["OpenAI 兼容 HTTPS 模型<br/>VLM 识图 / LLM 摘要"]
    end

    SiYuan[("思源笔记 SiYuan<br/>/Inbox 笔记 & 本地资源")]

    Shortcut -->|"POST /api/v1/ingest"| Ingress --> API
    IM --> AstrBot -->|"内部 RPC"| API
    API --> PG
    API -.->|"唤醒信号"| Redis -.-> Worker
    PG <-->|"认领 / 租约恢复"| Worker
    Worker -.->|"视频字幕/转写"| Media
    Worker -.->|"识图/摘要"| AI
    Worker -->|"写入文档与截图"| SiYuan
    Worker -.->|"异步结果回执"| AstrBot -.-> IM
```

---

## 快速开始

完整生产部署、网络边界说明、IM 平台接入及备份策略，请查阅 **[部署与联调手册](docs/note-agent-stack.md)**。以下为核心栈快速启动流程：

### 环境要求

- Linux 主机（推荐），安装 **Docker Engine 28+** 与 **Docker Compose v2**
- 如需开启视频转写（`--profile media`）或 IM 网关（`--profile im`），请按 [docker-compose.yml](docker-compose.yml) 中的内存限额预留相应资源

### 1. 克隆仓库并准备环境变量

```bash
git clone https://github.com/Liubailu-code/tangram-notes.git
cd tangram-notes
cp .env.example .env
chmod 600 .env
```

编辑 `.env`，为每个 `CHANGE_ME` 字段生成独立的随机密钥（可用 `openssl rand -hex 32`），并将 `PUID` / `PGID` 设为宿主机运行用户 UID/GID。

### 2. 初始化持久化目录

```bash
mkdir -p data/siyuan/workspace data/postgres data/redis
# 如需启用 IM 网关或 QQ：
# mkdir -p data/astrbot/plugins data/napcat/qq data/napcat/config
chown -R "${PUID:-1000}:${PGID:-1000}" data/siyuan
```

### 3. 启动基础服务并初始化思源笔记

```bash
docker compose config --quiet
docker compose up -d postgres redis siyuan local-ingress
```

通过 SSH 端口转发在本地浏览器打开思源笔记（默认仅监听宿主机回环 `127.0.0.1:6806`）：

```bash
ssh -L 6806:127.0.0.1:6806 user@your-server
```

1. 访问 `http://127.0.0.1:6806`，输入 `.env` 中的 `SIYUAN_ACCESS_AUTH_CODE` 解锁。
2. 新建并打开一个独立的收件箱笔记本（例如 `Inbox`）。
3. 在「设置 → 关于」复制 API Token，填入 `.env` 的 `SIYUAN_API_TOKEN`。
4. 调用思源接口获取笔记本 ID，填入 `SIYUAN_DEFAULT_NOTEBOOK_ID`：
   ```bash
   curl -s -X POST http://127.0.0.1:6806/api/notebook/lsNotebooks \
     -H "Authorization: Token <YOUR_SIYUAN_API_TOKEN>"
   ```

### 4. 启动收录 API 与 Worker

```bash
docker compose up -d --build agent-api agent-worker
docker compose ps
```

### 5. 冒烟验证

```bash
# 健康检查
curl --fail-with-body http://127.0.0.1:8000/healthz

# 提交一条测试收录（使用 .env 中设置的 INTERNAL_API_TOKEN）
curl --fail-with-body http://127.0.0.1:8000/api/v1/ingest \
  -H "X-Internal-Token: $INTERNAL_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"Tangram Notes deployment smoke test"}'

# 查询任务状态（将 JOB_ID 替换为上一步返回的 id）
curl --fail-with-body http://127.0.0.1:8000/api/v1/jobs/JOB_ID \
  -H "X-Internal-Token: $INTERNAL_API_TOKEN"
```

状态流转为 `queued → running → succeeded` 后，即可在思源笔记对应笔记本的 `/Inbox` 目录下看到自动生成的文档。

### 6. 按需开启可选模块

| 模块 | 启动命令 | 说明 |
| --- | --- | --- |
| **IM 聊天机器人（飞书 / 企微）** | `docker compose --profile im up -d astrbot agent-api agent-worker` | 启动 AstrBot（回环 `6185`）并挂载内置 `astrbot_plugin_note_capture` 插件 |
| **视频字幕 / Whisper 转写** | 在 `.env` 设置 `MEDIA_ENABLED=1`，执行 `docker compose --profile media up -d --build agent-worker media` | 首次转写会自动下载 Whisper 模型并缓存至命名卷 `media_models` |
| **QQ 网关（可选）** | 自行准备并审查 NapCat 镜像后设置 `NAPCAT_IMAGE`，执行 `docker compose --profile im --profile qq up -d astrbot napcat` | 详见 [部署与联调手册](docs/note-agent-stack.md) |

---

## 使用方式

### 聊天软件私聊（飞书 / 企业微信 / QQ）

完成白名单 `ASTRBOT_ALLOWED_SENDERS` 配置后，直接向机器人私聊发送以下任一内容即可触发自动收录：

- **截图 / 图片**：直接发送 1–3 张图片（支持 JPEG / PNG / WebP，单次合计 ≤ 5 MiB），可附带文字说明。
- **B 站视频链接**：直接分享 `https://www.bilibili.com/video/BV...` 或 `https://b23.tv/...` 链接。
- **文字 / Prompt / 项目链接**：以 `收录 ` 或 `/收录 ` 开头发送内容（最长 20,000 字），例如：
  ```text
  收录 一个很棒的系统提示词模板：...
  ```

机器人会立即回复「已接收，后台处理中。」（重复内容会提示已收录状态）；后台写入思源笔记后，将异步回推「已写入思源笔记。」。

### HTTP API / 手机快捷指令

- **收录接口**：`POST /api/v1/ingest`（鉴权头：`X-Internal-Token: <INTERNAL_API_TOKEN>`）

```json
{
  "text": "收藏一个值得深入研究的开源项目：https://example.com",
  "url": "https://www.bilibili.com/video/BV1xx411c7mD",
  "images": ["<base64-encoded-jpeg-png-or-webp>"]
}
```

> 说明：`text`、`url`、`images` 至少提供一项；`url` 仅用于受支持的视频链接（若省略且 `text` 中包含 B 站链接也会自动提取），普通网页链接直接放在 `text` 即可。成功接收返回 HTTP `202` 与 `{"id": "...", "state": "queued", "duplicate": false}`。

- **状态查询**：`GET /api/v1/jobs/{job_id}`（返回任务状态、重试次数、思源 `document_id`、处理警告及错误码）。

### 思源笔记产出格式

每条收录会在目标笔记本下自动创建文档 `/Inbox/YYYY-MM-DD <job_id>`，按实际启用的能力依次组织为：

1. `## 摘要（AI）`（配置 LLM 后自动生成）
2. `## 原始内容`（原始文字 / Prompt / 链接）
3. `## 视频来源` 与 `## 视频字幕或转写`（包含 B 站链接且开启 Media 时）
4. 本地化截图（写入思源资源库 `assets/capture-<sha256>.jpg`）与 `## 截图识别（AI）`（配置 VLM 后自动生成）
5. `## 处理提示`（若某项可选分析失败，如无字幕或模型超时，会在保留原始内容的同时明确标注）

---

## 环境变量配置

完整模板见 [.env.example](.env.example)，核心参数如下：

| 分类 | 变量 | 必填 | 说明 |
| --- | --- | --- | --- |
| 基础与思源 | `TZ`, `PUID`, `PGID` | 推荐 | 时区与数据目录属主 UID/GID |
| 基础与思源 | `SIYUAN_ACCESS_AUTH_CODE` | 是 | 思源笔记访问锁屏密码 |
| 基础与思源 | `SIYUAN_API_TOKEN`, `SIYUAN_DEFAULT_NOTEBOOK_ID` | Token 必填 | 思源 API Token；笔记本 ID 可留空，自动选择首个笔记本 |
| 数据库与队列 | `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `REDIS_PASSWORD` | 是 | 任务库与 Redis 认证信息 |
| 收录鉴权 | `INTERNAL_API_TOKEN` | 是 | 个人快捷指令 / API 令牌（≥ 32 位可打印字符） |
| IM 网关（可选） | `ASTRBOT_INIT_PASSWORD`, `GATEWAY_API_TOKEN`, `ASTRBOT_CALLBACK_TOKEN`, `ASTRBOT_ALLOWED_SENDERS` | 开启 `im` 时 | AstrBot 初始密码、独立网关/回执令牌及白名单（`适配器实例ID:发送者ID`） |
| 视频转写（可选） | `MEDIA_ENABLED`, `VIDEO_MAX_DURATION_SEC`, `WHISPER_MODEL_SIZE` | 开启 `media` 时 | 启用视频处理、最大时长（1–3600 秒）及 Whisper 模型规格（默认 `small`） |
| AI 模型（可选） | `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | 否 | 一组同时用于整理与识图的 OpenAI 兼容接口；本机回环可用 HTTP，外部地址必须 HTTPS |
| AI 独立覆盖（可选） | `LLM_*`, `VLM_*` | 否 | 仅在需要文本/视觉分离模型时覆盖 `AI_*` 配置 |
| 网页剪藏 | `WEB_CLIPPER_ENABLED` | 否 | 默认关闭。仅在信任提交者且网络已禁止访问内部服务时启用 HTTPS 抓取；关闭或失败时保留原链接 |
| 云端语音转写（可选） | `ASR_BASE_URL`, `ASR_API_KEY`, `ASR_MODEL` | 否 | 显式配置兼容的 HTTPS 服务和模型；不影响 B 站字幕或本地视频转写 |
| 语音转写模式 | `ASR_MODE`, `VOICE_MAX_DURATION_SEC` | 否 | `cloud`（默认）、`local`（Full）或 `disabled`；本地模式默认限 180 秒，可设为 1–600 秒 |

---

## 项目结构

```text
.
├── agent/                                  # 核心后端服务（API / Worker / Media）
│   ├── app/
│   │   ├── core/                           # 两条路线共享的批次、拆分与整理内核
│   │   ├── stores/                         # SQLite Lite / PostgreSQL Full + asset spool
│   │   ├── sinks/                          # SiYuan 与 Markdown Vault 适配器
│   │   ├── extractors/                     # 图片、网页与视频解析边界
│   │   ├── ai/                             # 统一 OpenAI-compatible 模型客户端
│   │   ├── entrypoints/                    # lite_app / full_api / full_worker
│   │   ├── main.py                         # FastAPI 收录与状态查询接口
│   │   ├── contracts.py                    # 请求校验、图片检查与幂等摘要
│   │   ├── store.py                        # PostgreSQL 持久化、租约与 Redis 唤醒
│   │   ├── schema.sql                      # 任务表结构与索引定义
│   │   ├── worker.py                       # 异步任务消费、重试与 IM 回执推送
│   │   ├── processing.py                   # 思源写入、图片处理与 LLM/VLM 调用
│   │   ├── media.py                        # B 站字幕/音频抓取与白名单代理服务
│   │   ├── media_child.py                  # 受资源限制的媒体子进程封装
│   │   └── transcribe.py                   # faster-whisper 本地音频转写
│   ├── tests/
│   │   └── test_stack.py                   # 单元测试与 PostgreSQL 集成测试
│   ├── Dockerfile                          # 多阶段镜像（base / media）
│   ├── requirements.txt                    # 核心运行依赖
│   └── requirements-media.txt              # 媒体与转写可选依赖
├── integrations/
│   └── astrbot_plugin_note_capture/        # AstrBot 私聊收录与异步回执插件
├── deploy/
│   └── nginx/
│       ├── local-ingress.conf              # 本地回环隔离入口代理配置
│       └── note-agent.conf.example         # 生产 HTTPS 反向代理样例
├── docs/
│   └── note-agent-stack.md                 # 详细部署、安全边界、IM 接入与运维手册
├── scripts/
│   └── repository_audit.py                 # 敏感文件/密钥审计与文档断链检查
├── docker-compose.yml                      # 全栈容器编排与网络隔离定义
├── .env.example                            # 环境变量配置模板
├── CONTRIBUTING.md                         # 贡献与本地验证指南
├── SECURITY.md                             # 安全模型与漏洞反馈说明
├── CODE_OF_CONDUCT.md                      # 社区行为准则
├── CHANGELOG.md                            # 版本变更记录
└── LICENSE                                 # MIT 开源许可证
```

---

## 语音收录

云端模式适用于 Lite 和 Full：配置 `ASR_BASE_URL`、`ASR_API_KEY` 和 `ASR_MODEL`，
重启 Worker 后即可收录语音。
HTTP 入口仍为 `POST /api/v1/ingest`，JSON 的 `audio` 字段是 WAV、Ogg 或 MP3 的原始 Base64，
解码后不超过 5 MiB。每次一条，可带文字，不与图片或视频一起提交。AstrBot 私聊只接受
已落地到其临时目录中的语音，插件不会自行下载远程音频。

云端模式会将原始语音送至配置的服务。若启用了文本模型，转写结果会进入同一整理流程。
笔记只保存转写文本，原音频在本地素材暂存区按 TTL 清理。
未配置或转写失败不会写空笔记，可在控制台查看失败原因。

Full 可在 `.env` 中设置 `ASR_MODE=local`，使用独立的离线语音服务。
首次使用或更换 `WHISPER_MODEL_SIZE` 时先下载模型，然后启动语音服务：

```bash
docker compose --profile media build media
docker compose --profile media run --rm --no-deps media python -m app.transcribe --prefetch
docker compose --profile local-asr up -d --build agent-worker voice-media
```

可用 `docker compose --profile local-asr ps voice-media` 查看就绪状态。若显示
`unhealthy`，用 `docker compose exec voice-media python -m app.transcribe --check-cache`
检查本地缓存；退出码 `78` 表示模型配置无效或缓存缺失。就绪检查不运行模型推理。

预下载需要联网，但不读取任何笔记音频。运行时语音服务只加入内部网络，模型缓存只读，
本地服务或模型不可用时不会回退到云端。语音原件不出本地服务，
但若配置了云端 `LLM_*`，转写文本仍可能发送给文本模型。此 profile 无需启用视频转写。

## 本地开发与测试

需要 **Python 3.12**。本地测试默认使用模拟的思源与 HTTP 服务，不会访问真实聊天账号或第三方模型：

```bash
python -m pip install -r agent/requirements.txt PyYAML
PYTHONPATH=agent python -m unittest discover -s agent/tests -v
python scripts/repository_audit.py
```

在 Windows PowerShell 中：

```powershell
$env:PYTHONPATH = 'agent'
python -m unittest discover -s agent/tests -v
python scripts/repository_audit.py
```

完整开发约定与 CI 验证范围见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 当前边界与规划

当前版本聚焦于**稳定、安全、低摩擦地跑通「多端收录 → 自动整理 → 思源沉淀」核心闭环**：

- **当前支持**：文本 / Prompt、本地化截图（JPEG/PNG/WebP）、B 站公开单视频及 `b23.tv` 分享链；飞书 / 企业微信 / 可选 QQ / HTTPS 快捷指令入口；思源归档，Lite 还支持 Joplin、Memos 和本地 Markdown 库；任意 OpenAI 兼容 HTTPS LLM & VLM。
- **当前限制**：暂不处理视频关键帧抽取、付费/登录态/直播视频；普通网页链接目前按原文本收录，不自动抓取正文；素材在本地 spool 按 TTL 清理，部署者仍应制定备份与留存策略。
- **欢迎共建的方向**：更多内容源解析、多笔记本路由、跨后端的原生标签与关联笔记等。

---

## 安全与隐私

- 实际笔记内容、任务数据库、运行密钥（`.env`）与备份均被 `.gitignore` 与 `scripts/repository_audit.py` 严格排除，**不会进入 Git 仓库**。
- 开启第三方 LLM / VLM 后，相关文本或截图会通过 HTTPS 发送至你配置的模型供应商；如注重完全本地化隐私，可留空模型配置或指向自建本地推理网关。
- 若发现安全隐患，请勿公开提交 Issue，请按 [SECURITY.md](SECURITY.md) 指引私下反馈。

---

## 贡献与社区

欢迎任何形式的贡献——无论是提交 Bug 报告、功能建议，还是直接发起 Pull Request！

- 提交前请阅读 [贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md) 与 [行为准则（CODE_OF_CONDUCT.md）](CODE_OF_CONDUCT.md)。
- 版本变更记录详见 [CHANGELOG.md](CHANGELOG.md)。

## 致谢

本项目站在以下优秀开源项目的肩膀上构建：

- [SiYuan（思源笔记）](https://github.com/siyuan-note/siyuan) — 隐私优先的本地知识管理系统
- [AstrBot](https://github.com/AstrBotDevs/AstrBot) — 多平台即时通讯机器人框架
- [FastAPI](https://fastapi.tiangolo.com/)、[PostgreSQL](https://www.postgresql.org/)、[Redis](https://redis.io/) — 稳定可靠的异步收录后端基石
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) & [faster-whisper](https://github.com/SYSTRAN/faster-whisper) — 视频字幕与本地语音转写支持

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
