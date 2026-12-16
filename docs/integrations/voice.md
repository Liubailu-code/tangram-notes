# 语音收录

云端模式适用于 Lite 和 Full：配置 `ASR_BASE_URL`、`ASR_API_KEY` 和 `ASR_MODEL`，
本机保存到 `.env` 后重启服务。容器部署请重新执行 Compose 启动命令，Full 需要同时更新 `agent-api` 和 `agent-worker`，以保持控制台显示与实际转写配置一致。
HTTP 入口仍为 `POST /api/v1/ingest`，JSON 的 `audio` 字段是 WAV、Ogg 或 MP3 的原始 Base64，
解码后不超过 5 MiB。每次一条，可带文字，不与图片或视频一起提交。AstrBot 私聊只接受
已落地到其临时目录中的语音，插件不会自行下载远程音频。

云端模式会将原始语音送至配置的服务。若启用了文本模型，转写结果会进入同一整理流程。
笔记只保存转写文本，原音频在本地素材暂存区按 TTL 清理。
未配置或转写失败不会写空笔记，可在控制台查看失败原因。

Full 可在 `.env` 中设置 `ASR_MODE=local`，使用独立的离线语音服务。
首次使用或更换 `WHISPER_MODEL_SIZE` 时先下载模型，然后启动语音服务：

```bash
docker compose -f deploy/compose.full.yml --profile media build media
docker compose -f deploy/compose.full.yml --profile media run --rm --no-deps media python -m app.transcribe --prefetch
docker compose -f deploy/compose.full.yml --profile local-asr up -d --build agent-api agent-worker voice-media
```

可用 `docker compose -f deploy/compose.full.yml --profile local-asr ps voice-media` 查看就绪状态。若显示
`unhealthy`，用 `docker compose -f deploy/compose.full.yml exec voice-media python -m app.transcribe --check-cache`
检查本地缓存；退出码 `78` 表示模型配置无效或缓存缺失。就绪检查不运行模型推理。

预下载需要联网，但不读取任何笔记音频。运行时语音服务只加入内部网络，模型缓存只读，
本地服务或模型不可用时不会回退到云端。语音原件不出本地服务，
但若配置了云端 `LLM_*`，转写文本仍可能发送给文本模型。此 profile 无需启用视频转写。
