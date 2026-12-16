<div align="center">

# Tangram Notes

**随手丢进去的文字、截图和链接，自动整理成你的本地笔记。**

免 Docker 也能直接用 Python 跑起来，任务存在本地 SQLite，笔记落到你的 Markdown / Obsidian 目录；需要时再按需接入 AI、思源笔记、Joplin、Memos 或聊天机器人。

[![CI](https://github.com/Liubailu-code/tangram-notes/actions/workflows/ci.yml/badge.svg)](https://github.com/Liubailu-code/tangram-notes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)](agent/requirements.txt)

[为什么做它](#为什么做-tangram-notes) · [核心体验](#核心体验) · [快速开始](#快速开始) · [AI 与收录入口](#ai-配置与收录入口) · [架构与数据流](docs/architecture.md) · [部署手册](docs/note-agent-stack.md)

</div>

---

## 为什么做 Tangram Notes

平时刷到一条好用的 Prompt、一篇技术帖、一段干货视频，或者一张想留着复盘的截图，我们大多习惯顺手转发给“文件传输助手”或丢进相册收藏夹——结果过几天就再也想不起来翻。可真要切到笔记软件里新建文档、上传图片、写摘要、打标签，又太打断当下的节奏。

Tangram Notes 想解决的就是这层记录摩擦：**你只管随手发出去，剩下的去重、存图、识图整理和归档，交给后台悄悄完成。**

---

## 核心体验

- **先跑起来，再按需折腾**：本机装好 Python 3.12 就能直接运行，不需要先配 PostgreSQL、Redis 或 Docker；后续想长期挂在服务器或 NAS 上，也随时可以切到 Docker Lite 或 Full 方案。
- **笔记留在你自己手里**：默认直接写成标准 Markdown 文件，把目录指到你的 Obsidian 或 Logseq 库就能无缝衔接；同样支持接入 **思源笔记**、**Joplin** 与 **Memos**。
- **多种顺手的收录入口**：既可以在浏览器控制台直接贴文字、传截图试录，也能用手机快捷指令 / Webhook 调用 HTTP 接口，或配合 AstrBot 在飞书、企业微信、QQ 私聊里直接发送（连发多张截图还能自动合并或按主题拆分）。
- **AI 可选，不配也能好好用**：接上任意 OpenAI 兼容模型（DeepSeek、OpenAI、硅基流动或本地 Ollama）就能自动起标题、提炼摘要、识图与打标签；暂时不配 AI 时，也会把原文、链接和截图规规整整存进收件箱。
- **任务落盘不丢件**：每条收录都会先写入本地 SQLite（Full 模式为 PostgreSQL），自动去重，失败后可以在控制台查看原因并一键重试。

---

## 快速开始

先按你的使用习惯选一种方式：

| 方式 | 适合谁 | 核心特点 |
| --- | --- | --- |
| **[本机直接运行](#方式一本机直接运行免-docker推荐)**（推荐） | 个人日常体验、Obsidian / 本地 Markdown 用户 | 免 Docker，2 分钟跑通，浏览器本机免密进控制台 |
| **[Docker Lite](#方式二docker-lite轻量容器)** | 习惯容器管理，或想一起拉起聊天机器人 | 单容器 SQLite 架构，可选 `--profile im` 启 AstrBot |
| **[Full 自托管](docs/note-agent-stack.md)** | 服务器 / NAS 长期运行、强隐私隔离 | PostgreSQL + Redis + 思源笔记 + 媒体/离线语音转写 |

### 方式一：本机直接运行（免 Docker，推荐）

需要 **Python 3.12**。在仓库根目录依次执行：

**Windows（PowerShell）：**

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r agent\requirements.txt
.venv\Scripts\python scripts\configure.py
.venv\Scripts\python scripts\run_local.py
```

**macOS / Linux：**

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r agent/requirements.txt
.venv/bin/python scripts/configure.py
.venv/bin/python scripts/run_local.py
```

首次运行 `configure.py` 时，一路回车即可将笔记保存到 `data/vault`，跳过 AI 和聊天机器人。向导会在仓库根目录生成 `.env`，默认开启**本机免密控制台**。如果已有 `.env`，向导会保留原来的控制台验证方式。

服务启动后，浏览器打开 [http://127.0.0.1:8000/](http://127.0.0.1:8000/)：
1. 在首页「快速收录」里粘贴一段文字或选择一张截图，点击「提交收录」。
2. 等状态变成「已归档」，打开 `data/vault/Inbox` 或自选笔记库的 `Inbox` 目录查看 Markdown 笔记。

在「配置中心」切换笔记后端、修改目录或填写 AI Key，点击「保存配置」后对新任务生效。也可以重新运行 `.venv/bin/python scripts/configure.py`，再重启服务。只想补齐缺失的默认值和本机令牌时，运行 `.venv/bin/python scripts/configure.py --non-interactive`，已有 AI 配置保持不变。

日常收录有几个快捷用法。

- 直接粘贴截图，按 `Ctrl + Enter` 或 `⌘ + Enter` 提交。收到任务编号即可继续输入，其他收录标签中的草稿会保留到当前页面关闭或刷新。
- 没有开启 AI 时，文字首行写成 `# 项目复盘` 即可指定笔记标题。省略标题时，默认用收录时间和任务编号前缀命名。
- 「任务队列」按批次查进度，「归档笔记」按篇查标题、路径和标签。两处都能搜索全部历史记录。多图任务可在收录后 48 小时内拆分或合并，旧版笔记仍保留在笔记库。

### 方式二：Docker Lite（轻量容器）

安装 Docker 和 Compose v2 后，在仓库根目录执行以下命令。初始化脚本使用 OpenSSL 或 Python 3 生成令牌，创建 SQLite 和笔记目录，并在 Linux 上补齐容器运行所需的用户 ID 和组 ID。

```bash
bash scripts/setup.sh lite
docker compose up -d
```

打开 [http://127.0.0.1:8000/](http://127.0.0.1:8000/)，输入宿主机 `.env` 中的 `INTERNAL_API_TOKEN`，点击「解锁工作台」。容器模式的配置只读。要换笔记目录，请修改宿主机 `.env` 中的 `MARKDOWN_VAULT_HOST_PATH`，确认目录可写后重新运行 `docker compose up -d`。容器内的挂载路径固定为 `/notes`。

需要同时开启聊天机器人时，加上 `im` profile：

```bash
docker compose --profile im up -d
```

AstrBot 管理面板位于 [http://127.0.0.1:6185](http://127.0.0.1:6185)。如果暂时拉取不到预构建镜像，也可以从本地源码构建启动：

```bash
docker compose -f docker-compose.yml -f compose.dev.yml up -d --build
```

### 方式三：Full 自托管（服务器 / NAS）

需要独立的 PostgreSQL、Redis、托管思源笔记、多网段隔离，或者开启 B 站字幕与离线语音转写时，请直接查看 [Full 部署手册](docs/note-agent-stack.md)。

---

## AI 配置与收录入口

### AI 预设

运行 `scripts/configure.py` 时可以直接从常见服务里选一个，也可以选择自定义或直接跳过：

| 提供商 | 默认 Base URL | 默认模型参考 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| Ollama（本机） | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` |

自定义远程 AI 服务请使用 HTTPS，本机服务可以使用回环 HTTP 地址。切换服务地址时需重新填写密钥。向导先保存配置，再发送一条简短的测试请求，连接失败也可以稍后重试。

### 常用入口与收录方式

| 场景 | 入口 / 方式 | 说明 |
| --- | --- | --- |
| 网页试录与管理 | `http://127.0.0.1:8000/` | 支持文字、截图、B 站视频链接和已配置转写的语音，查看状态、重试任务、修改本机配置 |
| 手机快捷指令 / Webhook | `POST /api/v1/ingest` | 携带请求头 `X-Internal-Token`，支持文字、网页链接、B 站链接、图片与语音 |
| 查询任务结果 | `GET /api/v1/jobs/{job_id}` | 携带 `X-Internal-Token`，返回归档状态、标题、路径与标签 |
| 聊天软件私聊收录 | AstrBot 插件 | 支持飞书、企业微信与 QQ；启动后私聊发送 `/bind 配对码` 即可绑定 |
| 健康检查 | `GET /healthz` | 检查服务存活与基础配置状态 |

> **安全边界**：本机免密访问仅在 `CONSOLE_AUTH_MODE=local` 且来自本机回环地址时对控制台生效；手机快捷指令、Webhook 等外部收录接口依然严格校验 `.env` 中的 `INTERNAL_API_TOKEN`。

---

## 目录速览

```text
.
├── agent/app/core/                 # 聚合、语义拆合、结构化整理与纠错
├── agent/app/stores/               # SQLite 与 PostgreSQL 状态存储及版本迁移
├── agent/app/sinks/                # Markdown、思源、Joplin、Memos 写入适配器
├── agent/app/entrypoints/          # Lite 单进程入口（lite_app.py）
├── integrations/                   # AstrBot 私聊收录与回执插件
├── scripts/configure.py            # 跨平台交互配置向导
├── scripts/run_local.py            # 免 Docker 本机启动入口
├── scripts/setup.sh                # Docker Lite / Full 初始化脚本
├── scripts/run_tests.py            # 临时目录下运行测试
├── data/agent-lite/                # 本机 SQLite、附件暂存区（不入库）
└── data/vault/                     # 默认 Markdown 笔记库（不入库）
```

---

## 本地测试与检查

创建 Python 3.12 虚拟环境后，运行以下命令。测试入口为配置文件、SQLite、附件和笔记库分配临时路径，默认使用模拟后端。

**macOS / Linux：**

```bash
.venv/bin/python -m pip install -r agent/requirements.txt PyYAML
.venv/bin/python scripts/run_tests.py -v
.venv/bin/python scripts/repository_audit.py
```

**Windows（PowerShell）：**

```powershell
.venv\Scripts\python -m pip install -r agent\requirements.txt PyYAML
.venv\Scripts\python scripts/run_tests.py -v
.venv\Scripts\python scripts/repository_audit.py
```

仅检查安装和配置流程可运行 `.venv/bin/python scripts/run_tests.py -p test_onboarding.py -v`。PostgreSQL 集成测试和媒体镜像测试默认跳过。[CI](.github/workflows/ci.yml) 使用独立的 PostgreSQL 服务和媒体容器运行这些测试，并验证 Lite 和 Full 均可写入 Markdown。

---

## 延伸文档

- [架构、数据流与任务恢复](docs/architecture.md)
- [Full 服务器部署与安全架构](docs/note-agent-stack.md)
- [接入 Joplin Desktop](docs/integrations/joplin.md)
- [接入 Memos](docs/integrations/memos.md)
- [语音收录与离线转写](docs/integrations/voice.md)
- [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md)

## License

基于 [MIT License](LICENSE) 开源。
