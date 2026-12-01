# 飞书收录与自动整理：服务器运行说明

最新能力与剩余事项见 [当前执行清单](capture-current-status.md)。原始接入验证版本已升级为图文自动提取/整理与视频链接/概要版本。

日期：2026-11-27。目标服务器由用户提供 SSH 别名 `aliserver`；不在文档或安装包中保存 SSH 密钥、App Secret 或模型密钥。

部署检查结果：已安装 Node 22.23.5，官方校验和核对通过；服务处于 `active/running`，运行账号为 `tangram`，数据目录权限为 `700`。已完成真实凭证配置、账号绑定和文字/图片收录。图片下载曾缺少消息读取权限；新增 `im:message:readonly` 并发布后，原两条失败请求重试成功，失败队列为零，事件重放检查通过。

## 当前交付范围

- 使用官方 Node SDK 1.77.0 接收飞书长连接消息。
- 仅处理明确绑定用户的单聊；首次绑定码有效期 30 分钟，数据库持久化绑定，不自动开放给群成员。
- 文字、截图、富文本图文保存在原有 SQLite/事件/资产模型中，默认未归类。
- 同组图文只创建一条笔记；消息去重、失败后重试、重启恢复、回执独立重试。
- 交互卡片支持最近笔记、知识树逐层浏览、配文、原图和整理；新版 `card.action.trigger` 长连接回调已配置，用户实测通过。
- 新增笔记、标题与正文编辑、分类创建/移动、删除与回收站恢复通过相同 `Store.apply` 写入；使用方式见 [笔记管理](feishu-note-management.md)。`feishu_operations` 保存按账号和单聊限定、30 分钟有效的输入与操作预览；无需新增飞书权限。
- 原图从云端资产重新上传后发送，应用内缓存图片 Key；回复原收集消息或新版笔记卡片的文字追加到同一笔记，不覆盖已有正文。
- “最近”“未归类”“查找：关键词”“打开：编号”“下一页”“上一页”“帮助”是确定性检索/阅读指令。
- 当前已启用文字/截图提取与整理，每日自动处理请求上限为 50 次。视频可取得字幕/音频时生成概要，取不到时保存链接；无画面提取。
- 原本机笔记已增量迁入云端，双方原数据均保留。电脑现在应使用 SSH 转发的云端工作台；迁移前本机库为留存副本。

## 部署目录

| 内容 | 路径 |
|---|---|
| 应用与打包前端 | `/opt/tangram/app` |
| 官方 Node 22 运行时 | `/opt/tangram/runtime` |
| 服务数据与原始图片 | `/var/lib/tangram` |
| 飞书凭证 | `/var/lib/tangram/feishu.json`（仅服务用户可读写） |
| 服务单元 | `/etc/systemd/system/tangram.service` |
| 凭证配置向导 | `/opt/tangram/configure-feishu.sh` |

应用以 `tangram` 系统用户运行，由 systemd 开机启动；HTTP 只监听 `127.0.0.1:5177`，没有开放公网笔记网站端口。飞书连接从服务器主动向外建立，不需要填写公网事件回调地址。

## 首次连接

在本机自己的交互式终端执行，不能在普通聊天文本中填写密钥：

```powershell
ssh -t aliserver "bash /opt/tangram/configure-feishu.sh"
```

输入 App ID 与隐藏输入的 App Secret 后，配置脚本重启服务并给出绑定指令。完成后台长连接订阅、事件和版本发布后，在机器人单聊发送绑定指令。完整顺序见 [配置说明](feishu-capture-setup.md)。

## 检查服务

```powershell
ssh aliserver "systemctl is-active tangram"
ssh aliserver "journalctl -u tangram -n 30 --no-pager"
```

日志不输出 App Secret、模型密钥或原始消息正文。SDK 启动日志只说明客户端已启动，连接是否真正建立需结合飞书后台在线状态与实际消息测试判断。

重启与停止：

```powershell
ssh aliserver "systemctl restart tangram"
ssh aliserver "systemctl stop tangram"
```

若要从电脑查看服务器上的工作台，可在一个保持开启的本机终端运行：

```powershell
ssh -N -L 15177:127.0.0.1:5177 aliserver
```

然后访问 `http://127.0.0.1:15177`。这是 SSH 加密转发，不是公开网站，也没有开放服务器 5177 端口给公网。

## 验证与限制

本地飞书专项覆盖 42 项（原有 32 项，加官方 SDK 连接本地 HTTP 夹具的 10 项资源下载检查），另有 27 项存储和 9 项进程重启/OCR 回归。专项使用独立测试库，不接触用户真实凭证或调用模型；资源检查覆盖真实 SDK 的二进制错误响应流、权限错误、原图字节和恢复去重。服务器也通过了原 32 项及新增 10 项，并已实际恢复用户的图片请求。

## 图片下载报错 99991672

这是消息资源读取权限不足，不能按网络故障反复重试。新版会明确提示申请应用身份权限 `im:message:readonly` 并发布；服务端仅记录错误类型、API 错误码和 HTTP 状态，不保存 Axios 请求头或原始错误响应。

权限变更发布后，先只读验证，不发送聊天消息：

```powershell
ssh aliserver "cd /opt/tangram/app && runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/feishu-diagnose.mjs"
```

确认下载成功后可显式恢复失败图片，默认只做只读统计（不改动队列，也不恢复文字或其他账号请求）。先检查待恢复数量：

```powershell
ssh aliserver "cd /opt/tangram/app && runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/feishu-retry-images.mjs"
```

核对输出的待恢复图片数量无误后，为同一命令显式追加 `--commit` 参数执行重新入队：

```powershell
ssh aliserver "cd /opt/tangram/app && runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/feishu-retry-images.mjs --commit"
```

正常收录 worker 随后保存原图并发送原请求的结果回执，复用原消息和请求去重标识，不需要重发截图。

生产安装包只包含服务、已打包前端、锁定的 SDK 依赖清单和配置脚本，不包含现有笔记、配置密钥或开发依赖。首次安装脚本遇到已有部署目录/服务/同名用户会停止，不是覆盖升级脚本。

无域名阶段，手机通过飞书收集与阅读；服务器原图和提取材料可在电脑工作台查看。独立手机网页尚未发布。

## 日备份与恢复核验

`tangram-backup.timer` 每日北京时间 03:30 运行（调用 `node scripts/backup.mjs create`），结果位于 `/var/lib/tangram/backups`。运行 `systemctl start tangram-backup.service` 可手动新增一致性快照；快照不包含应用凭证文件。

对指定快照执行完整性校验或恢复到隔离目录核验时，显式传入 `verify` 或 `restore` 子命令参数：

```powershell
ssh aliserver "cd /opt/tangram/app && runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node scripts/backup.mjs verify /var/lib/tangram/backups/<快照目录>"
node app/scripts/backup.mjs restore <本地快照目录> <本地隔离恢复目录>
```

本轮已将真实快照复制到 `D:\Myworkbench\backups\server`，并恢复到隔离目录检查。后续持续复制到独立存储与保留周期仍待配置。
