# 贡献指南（Contributing）

感谢你关注并愿意参与 **Tangram Notes（Note Agent Stack）** 的共建！在参与社区讨论或提交代码前，请先阅读 [行为准则](CODE_OF_CONDUCT.md)。

## 如何参与贡献

- **反馈问题**：请使用 [问题报告模板](.github/ISSUE_TEMPLATE/bug.yml)，提供复现步骤、实际结果、预期结果以及宿主机/Compose 环境信息。
- **提出需求**：请使用 [功能需求模板](.github/ISSUE_TEMPLATE/feature.yml)，说明你的使用场景、当前痛点以及清晰的验收条件。
- **提交代码或文档改进**：Fork 仓库后基于 `main` 创建特性或修复分支并提交 Pull Request。

## 开发工作流

1. 从最新的 `main` 分支拉出工作分支（例如 `feat/your-feature`、`fix/your-bug` 或 `docs/update-guide`）。
2. 保持改动聚焦、职责单一；如需修改接口、环境变量或网络边界，请同步更新 [README.md](README.md)、[.env.example](.env.example) 与 [部署与联调手册](docs/note-agent-stack.md)。
3. 提交信息推荐使用 [Conventional Commits](https://www.conventionalcommits.org/) 风格（如 `feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`ci:`）。
4. 按 [PR 模板](.github/pull_request_template.md) 清晰说明变更原因、涉及的服务、本地验证命令及尚未覆盖的边界条件。

## 敏感数据与仓库卫生

**切勿**将任何真实运行数据或敏感信息提交到 Git 仓库中，包括但不限于：

- 真实笔记内容、图片附件、PostgreSQL/Redis/SQLite 数据库文件与备份
- `.env` 运行配置、API 密钥、私钥、会话令牌或平台凭证（`feishu.json`、`gateway.json`、`processing.json` 等）
- 示例配置文件（如 `.env.example`、`deploy/nginx/note-agent.conf.example`）必须只使用明显的占位符

## 本地测试与验证

本地验证需要 **Python 3.12**。测试套件使用模拟的思源接口与 HTTP 服务，不会访问真实聊天账号、公网视频或外部大模型接口。

### Linux / macOS

```bash
python -m pip install -r agent/requirements.txt PyYAML
PYTHONPATH=agent python -m unittest discover -s agent/tests -v
python -m compileall -q agent/app integrations
python scripts/repository_audit.py
```

### Windows PowerShell

```powershell
python -m pip install -r agent/requirements.txt PyYAML
$env:PYTHONPATH = 'agent'
python -m unittest discover -s agent/tests -v
python -m compileall -q agent/app integrations
python scripts/repository_audit.py
```

如本地安装了 Docker Compose v2，也建议验证编排配置：

```bash
docker compose --profile '*' config --quiet
docker compose -f deploy/compose.full.yml --profile '*' config --quiet
```

## CI 检查范围

每次推送到 `main` 或提交 Pull Request 时，GitHub Actions（[.github/workflows/ci.yml](.github/workflows/ci.yml)）会自动执行以下检查：

1. **Compose 配置校验**：检查 Lite 和 Full 入口及各自的 profile。
2. **核心单测与 PostgreSQL 集成测试**：在隔离的 PostgreSQL 16 服务上验证 API 契约、幂等去重、任务租约认领与恢复、Worker 写入思源及 AstrBot 插件语法。
3. **部署冒烟测试**：确认 Lite 能从控制台试录接口写出 Markdown，并验证停止 Redis 后 Full 仍可接收收录。
4. **仓库安全与文档审计**：运行 `scripts/repository_audit.py`，检查是否存在受禁文件、疑似令牌/私钥以及文档相对路径断链。

详细生产部署与联调步骤请参阅 [部署与联调手册](docs/note-agent-stack.md)。
