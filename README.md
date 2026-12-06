# Note Agent Stack

把手机快捷指令和即时消息中的文字、截图和 B 站链接收录到思源笔记。FastAPI 接收请求，PostgreSQL 保存任务并去重，Redis 唤醒 Worker，Worker 处理内容并写入思源。可选启用 AstrBot、QQ 网关、视频转写和文本/视觉模型。

## 开始部署

使用 Docker Engine 28+ 与 Compose v2。根据 [环境变量模板](.env.example) 配置密钥，按 [部署与联调手册](docs/note-agent-stack.md) 初始化思源笔记本，再启动收录服务。

- [Compose 配置](docker-compose.yml)：服务、网络与持久化目录。
- [HTTPS 入口样例](deploy/nginx/note-agent.conf.example)：只公开收录接口，管理入口默认仅监听宿主机回环。
- [贡献与测试](CONTRIBUTING.md)：本地验证及 CI 范围。

实际笔记、任务库、运行密钥和备份不进入 Git。
