#!/usr/bin/env bash
set -euo pipefail
runuser -u tangram -- env TANGRAM_ROOT=/var/lib/tangram /opt/tangram/runtime/bin/node /opt/tangram/app/scripts/model-setup.mjs
systemctl restart tangram
printf '%s\n' '服务已重启。请发一张新截图或一段文字，或打开旧笔记后发送“整理”。'
