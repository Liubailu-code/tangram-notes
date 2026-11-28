#!/usr/bin/env bash
set -euo pipefail
if [[ $(id -u) != 0 ]]; then
  printf '%s\n' '请使用服务器管理员运行本脚本。'
  exit 1
fi
runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node /opt/tangram/app/scripts/feishu-setup.mjs
systemctl restart tangram
printf '%s\n' '服务已重启。请在飞书后台确认长连接在线，订阅 im.message.receive_v1 并发布版本，然后发送向导显示的绑定指令。'
