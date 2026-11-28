# ADR-0001：Tauri + Rust 编排，不引入 Python sidecar

- 状态：Accepted
- 日期：2026-11-24
- 相关：[architecture.md](../architecture.md) §1、§10

## 背景

上一版方案建议用 Python + FastAPI 作为本地 AI 微服务，前端通过 HTTP 调用。理由是"AI 生态在 Python"。

这个理由在云端成立，在**本地分发**的桌面应用里不成立。要评估的是"一次 `git push` 之后，用户能不能拿到更新"，而不是"prompt 写起来爽不爽"。

## 决策

1. 桌面运行时：**Tauri 2.x + Rust**。
2. AI 编排（prompt 组装、Schema 校验、重试、用量记账）放在 Rust 侧，作为 `ModelGateway` 的实现。
3. **不随包发布** Python。Python 仅作为开发期的 prompt 实验与评测工具（`tools/eval/`，不进 `src-tauri`，不进安装包）。
4. 模型调用走 HTTP（`reqwest`），不依赖任何 SDK。

## 后果

**好的**
- 安装包几 MB 级，冷启动秒开，内存占用可控——这对"卖给非极客用户"是硬指标。
- 单一进程：没有端口冲突、没有 sidecar 孤儿进程、没有跨进程日志对齐、没有杀软误报两个可执行文件。
- 更新链路只有一条：Tauri updater 签一个包。
- 密钥管理只有一处：Rust 直接读 OS Keychain，不需要把 key 交给一个本地 HTTP 服务。

**坏的**
- 失去 Python 生态的现成库（LangChain、unstructured 等）。实际上 v1 需要的只有"HTTP POST + JSON Schema 校验 + 重试"，Rust 用 `reqwest` + `schemars`/`jsonschema` 完全够。
- 迭代 prompt 时需要重编译（增量编译约 2–5 秒）。缓解：把 prompt 与 Schema 放在 `assets/prompts/*.toml`，`include_str!` 编译期内嵌但**开发期支持热重载**，改 prompt 不重编译。
- 以后若要跑本地小模型（如量化 OCR/嵌入），需要 `ort`(onnxruntime) 绑定，编译时间变长。

## 我们拒绝了什么，为什么

| 备选 | 拒绝原因 |
|---|---|
| Python + FastAPI sidecar | 安装包 +80–150MB；需处理 PyInstaller 打包、代码签名、公证；更新需整包替换；两进程生命周期难管理（崩溃/残留）；本地 HTTP 端口是额外攻击面 |
| Electron + Node 主进程 | 包体与内存开销大（几十到几百 MB），对"轻量工具"定位是负担；Rust 侧能力（图像处理、SQLite 性能）需要额外 N-API 层 |
| 纯 Web + 浏览器存储（IndexedDB） | 无法可靠持有本地文件与大图，无法做后台作业，无法内容寻址落盘，用户数据受浏览器清理策略威胁 |
| 直接把模型 SDK 塞进前端（浏览器直连） | Key 暴露在前端进程；无法做用量记账与路由；CORS 与流式处理都受限 |

## 什么情况下应该重新审视

- 需要跑**本地大模型**（7B 级以上）做离线推理：Rust 生态的推理绑定成熟度确实不如 Python，届时可以把推理独立成一个**可选** sidecar，但网关契约不变。
- 需要大量 PDF/Office 解析（`unstructured` 级别的覆盖度）：可以接受一个**按需下载**的解析 sidecar，同样不改变 `ModelGateway` 与 `application` 层。
- 团队里没有 Rust 经验且交付时间极紧：退到 Electron + TS 全栈是合理妥协，但要把 `infra/` 边界守死，否则上云时全部重写。
