# Tangram Notes / Note Agent

新部署框架使用 Compose 运行异步收录服务：手机快捷指令或 AstrBot 提交内容，FastAPI 持久化任务，Worker 整理文本、截图和可选的 B 站转写，再写入思源笔记。

- [新栈部署与联调](docs/note-agent-stack.md) · [Compose 配置](docker-compose.yml) · [环境变量模板](.env.example)
- 历史 Tangram 工作区仍在 `app/`，可独立运行。新栈不会自动迁移或替换现有 SQLite 数据。

## 原 Tangram 工作区

本地优先的笔记工具：先保存原始图文，再整理、归类和复习。当前运行时是 React、Node.js 22 与 SQLite；Tauri/Rust 相关内容是早期架构规划。

- **收录**：文字、图片及链接；原文、原图与生成正文分别保存，支持请求去重、后台处理及重启恢复。
- **阅读**：知识树、未归类、嵌套收藏夹、多标签与拖动分栏，目录操作不占用笔记标签。
- **整理**：可配置模型、按需总结、提取材料与候选草稿，人工修改有保护。
- **飞书**：绑定后的单聊收录、浏览、编辑、分类与回收站；可选 Linux 服务部署与备份。

## 开始使用

需要 Node.js 22.13 或更新的 22.x、npm，以及 Git。


```sh
cd app
npm ci
npm run build
npm start
```

浏览器打开 http://127.0.0.1:5177 。默认数据目录为项目根目录的 data/；可用 TANGRAM_ROOT 指定其他目录。飞书、远程模型与媒体处理均为可选配置，不需要填写凭证即可使用本地工作台。

```sh
npm run test:server       # 隔离数据库、重启恢复、飞书及处理/备份回归
npm run test:ui          # 浏览器工作台交互
npm run test:agent       # 模型接口契约与笔记操作
npm run test:processing-ui
```

Windows 的原生 OCR 使用系统 Windows PowerShell/WinRT。浏览器回归使用 Playwright；具体运行和平台边界见 [应用说明](app/README.md)。CI 不调用真实付费模型或用户飞书账号。

## 维护记录

本仓库从 **2026-11-28** 开始建立真实 Git/GitHub 记录。首批 PR 是对已有代码的分批导入，使用 provenance:import 标签，不把历史需求整理当作当时实际发生的提交、评审或 CI。此前研究与设计记录保留在 [历史设计文档](docs/history/design-overview.md)。

- [提交批次与记录来源](docs/github-maintenance.md)
- [贡献及验证方式](CONTRIBUTING.md)
- [功能清单](docs/workspace-feature-inventory.md) · [界面规范](docs/workspace-design-system.md) · [架构决策](docs/adr/README.md)
- [飞书配置](docs/feishu-capture-setup.md) · [部署运维](docs/feishu-server-runbook.md)

数据库、原图、密钥、运行日志和备份不进入 Git。仓库分析导出默认写入已忽略的 repository-records/。
