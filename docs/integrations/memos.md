# Lite 接入 Memos

1. 在 Memos 26.11.3 中为收录账号创建独立的[个人访问令牌](https://usememos.com/docs/integrations/api-access)。
2. 设置 `NOTE_SINK=memos`、`MEMOS_API_TOKEN` 和 `MEMOS_BASE_URL`。地址填实例根地址，不加 `/api`；非回环地址必须使用 HTTPS。从容器部署时，填容器能访问的 HTTPS 地址。旧版 `/api/v1` 和 Blinko 不在支持范围内。
3. 启动后在本地控制台检查后端，再发一条带截图的测试收录。检查只验证令牌，不写入内容。

条目以 `PRIVATE` 创建，不加入共享空间；截图作为原生附件，整理出的标签写为 `#标签`。重试不会覆盖已写入的条目。当前不支持 `/move` 或关联笔记搜索。若附件上传后条目未能创建，重试会复用这些附件；放弃任务后可能需要在 Memos 中清理未关联附件。
