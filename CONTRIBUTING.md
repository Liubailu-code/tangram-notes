# 贡献与验证

从 `main` 创建分支，在 PR 中说明变更、验证结果及未验证的环境。不要提交笔记、附件、数据库、备份、会话令牌或运行用的 `.env`；示例配置只使用占位符。

## 本地测试

需要 Python 3.12。在仓库根目录安装 `agent/requirements.txt` 和测试依赖 PyYAML。测试使用模拟的思源及 HTTP 服务，不访问真实 IM 账号或模型。

```bash
python -m pip install -r agent/requirements.txt PyYAML
PYTHONPATH=agent python -m unittest discover -s agent/tests -v
python scripts/repository_audit.py
```

在 PowerShell 中，先执行 `$env:PYTHONPATH = 'agent'`，再执行测试命令。

CI 会额外在隔离的 PostgreSQL 上验证去重与租约恢复，检查 Compose 配置，启动核心服务并验证 Redis 停止后仍可收录。生产部署步骤见 [部署与联调手册](docs/note-agent-stack.md)。
