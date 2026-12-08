# Lite 接入 Joplin

1. 在 Joplin Desktop 的 Web Clipper 设置中启用服务，记录显示的端口与授权令牌。
2. 设置 `NOTE_SINK=joplin`、`JOPLIN_API_TOKEN` 和 `JOPLIN_NOTEBOOK_ID`。笔记本 ID 使用 [Joplin Data API 的笔记本列表](https://joplinapp.org/help/api/references/rest_api/#get-folders) 返回的 32 位十六进制 ID，不是名称。
3. 在与 Joplin 同一台机器运行 Lite 时，`JOPLIN_BASE_URL` 默认是 `http://127.0.0.1:41184`。容器里的回环地址指向容器自身；若 Web Clipper 只监听宿主回环，直接在宿主运行 Lite（安装 `agent/requirements.txt` 后，在 `agent` 目录执行 `python -m uvicorn app.entrypoints.lite_app:app --host 127.0.0.1 --port 8000`），或配置受限的 HTTPS 转发。不要把 Web Clipper 暴露到公网；转发日志也不要保留查询参数。
4. 启动后在本地控制台检查后端，再发一条带截图的测试收录。检查会验证令牌和目标笔记本，不会写入测试笔记。

Joplin 归档固定写入上述笔记本；截图作为原生附件。任务重试不会覆盖用户已编辑的笔记。当前不支持 Joplin 的 `/move`、原生标签或关联笔记搜索。已经完成的收录不会因切换后端而迁移；切换前先处理完待归档任务。
