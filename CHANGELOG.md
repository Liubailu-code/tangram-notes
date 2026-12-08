# 更新日志（Changelog）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，并采用 [语义化版本（Semantic Versioning）](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed
- SQLite 与 PostgreSQL 在启动时应用版本化迁移；素材回收会保留待处理及仍可拆合的任务引用。
- 根目录的 `docker compose up -d` 默认启动 Lite。已有 Full 部署使用 `docker compose -f deploy/compose.full.yml`，数据路径和项目名不变。

### Added
- 完善开源仓库文档体系：重写 [README.md](README.md)（补充项目初衷、架构图、快速开始、API 与使用指南），新增 [LICENSE](LICENSE)（MIT）、[SECURITY.md](SECURITY.md)、[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) 与本变更记录，并扩充 [CONTRIBUTING.md](CONTRIBUTING.md)。

## [1.0.0] - 2026-12-06

### Added
- **核心收录栈（Note Agent Stack）**：基于 FastAPI、PostgreSQL、Redis 与异步 Worker 的完整收录流水线，支持事务持久化、SHA-256 幂等去重、租约过期恢复、失败重试及 Redis 故障自动降级。
- **思源笔记集成**：支持确定性文档 ID 写入 `/Inbox` 收件箱，自动规范化并本地化上传 JPEG/PNG/WebP 截图，避免外链失效。
- **多端聊天软件接入**：内置 `astrbot_plugin_note_capture` 插件，通过 AstrBot 支持飞书长连接、企业微信自建应用及可选 QQ（OneBot v11 / NapCat）私聊白名单收录与异步处理回执。
- **可选视频转写与 AI 增强**：支持通过独立隔离的 `media` 服务提取 B 站公开视频及 `b23.tv` 短链字幕或调用 `faster-whisper`（CPU INT8）本地转写；支持接入 OpenAI 兼容 HTTPS VLM / LLM 进行截图识别与中文摘要。
- **安全与网络分段部署**：提供全栈 `docker-compose.yml`、本地回环隔离代理 `local-ingress`、生产 HTTPS Nginx 样例、自动化仓库安全/断链审计脚本及 GitHub Actions CI 工作流。
