# 脚本入口

日常回归使用 package.json 中的 test:server、test:ui、test:agent、test:processing-ui。这些检查创建隔离临时数据库，模型/飞书使用本地模拟接口。

配置与运维：feishu-setup.mjs、model-setup.mjs 为交互向导；backup.mjs、import-snapshot.mjs 管理指定数据目录；feishu-diagnose.mjs 为只读诊断，恢复类脚本要求显式 --commit。

历史手动验证脚本 seed.mjs、e2e.mjs、tree-check.mjs、maintask-check.mjs 会连接 BASE 指定的服务（默认本机 5177），其中部分会写入样例笔记。它们不属于 CI；请指向独立演示服务。fix-ps1-bom.mjs 会为指定目录的 PowerShell 文件补 BOM，也不在 CI 中自动执行。

服务器脚本与向导不依赖开发者固定盘符；操作范围由 TANGRAM_ROOT、BASE 或显式参数决定。部署脚本见 deploy/ 与 docs/feishu-server-runbook.md。
