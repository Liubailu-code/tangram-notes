# 维护约定

1. 为可复现的问题或明确功能建立 Issue，写清触发条件、期望结果与验收方式。既有功能导入使用 provenance:import，真实新改动使用 type:maintenance、type:bug 或 type:feature。
2. 从 main 新建短期分支。一项可独立审查的改动对应一个 PR；提交描述实际变更，正文使用 Closes #编号关联 Issue。
3. 在 app/ 中 npm ci，运行与变更相关的检查；界面改动还需类型检查、构建和浏览器回归。测试只使用独立临时数据库和本地模拟接口。
4. 在 PR 中记录验证结果和未验证边界。CI 通过后使用 merge commit 合并，保留分支提交与 PR 关系；无需为制造样本故意失败、伪造评审或添加虚假贡献者。

## 测试入口

- npm run test:server：SQLite/HTTP、重启、飞书消息和菜单、处理与备份。
- npm run build：TypeScript 检查与 Vite 构建。
- npm run test:ui、npm run test:agent、npm run test:processing-ui：真实无头浏览器与本地模拟模型接口。

首次运行浏览器回归可先执行 npx playwright install chromium。Linux 需要浏览器系统依赖时使用 npx playwright install --with-deps chromium。

浏览器检查可用 TANGRAM_BROWSER_EXECUTABLE 指定已安装的 Chrome/Chromium；未指定时 Windows 优先使用系统 Chrome，其余使用 Playwright 安装的 Chromium。CI 安装测试浏览器。Windows 专属 OCR 测试由 Windows runner 承担。

## 数据边界

不提交 data/、backups/、.tmp/、数据库、配置密钥或用户图片。模型/飞书配置通过交互向导或本地设置写入；日志和测试附件也可能包含用户内容，应先核对再分享。导出 GitHub 私有仓库记录同样受仓库访问权限约束。
