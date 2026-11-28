#!/usr/bin/env bash
# First install only: caller uploads the reviewed package to /tmp/tangram-feishu.tar.gz.
set -euo pipefail
if [[ $(id -u) != 0 || $(uname -m) != x86_64 ]]; then
  printf '%s\n' '此安装脚本要求 x86_64 Linux 管理员环境。'
  exit 1
fi
if [[ -e /opt/tangram || -e /etc/systemd/system/tangram.service ]]; then
  printf '%s\n' '部署目录或服务已存在，请使用专门的升级流程；本脚本不会覆盖。'
  exit 1
fi
if id tangram >/dev/null 2>&1; then
  printf '%s\n' 'tangram 用户已存在，先核对归属后再安装。'
  exit 1
fi
stage=$(mktemp -d /tmp/tangram-install.XXXXXX)
# Temporary staging is retained on failure for inspection. No automatic recursive deletion.
curl --fail --silent --show-error --proto '=https' --connect-timeout 10 --max-time 60 \
  https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$stage/SHASUMS256.txt"
archive=$(awk '$2 ~ /^node-v22\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$/ {print $2;exit}' "$stage/SHASUMS256.txt")
[[ "$archive" =~ ^node-v22\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$ ]]
curl --fail --silent --show-error --proto '=https' --connect-timeout 10 --max-time 180 \
  "https://nodejs.org/dist/latest-v22.x/$archive" -o "$stage/$archive"
(cd "$stage" && awk -v name="$archive" '$2==name' SHASUMS256.txt | sha256sum -c -)
mkdir -p /opt/tangram/runtime /opt/tangram/app
tar -xJf "$stage/$archive" --strip-components=1 -C /opt/tangram/runtime
tar -xzf /tmp/tangram-feishu.tar.gz -C /opt/tangram/app
export PATH="/opt/tangram/runtime/bin:$PATH"
cd /opt/tangram/app
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org --fetch-retries=1 --fetch-timeout=30000
node -e "import('@larksuiteoapi/node-sdk').then(m=>{if(!m.WSClient)process.exit(1)})"
(cd "$stage" && /opt/tangram/runtime/bin/node /opt/tangram/app/scripts/feishu-check.mjs)
(cd "$stage" && /opt/tangram/runtime/bin/node /opt/tangram/app/scripts/feishu-resource-check.mjs)
useradd --system --home-dir /var/lib/tangram --shell /usr/sbin/nologin tangram
install -d -o tangram -g tangram -m 700 /var/lib/tangram
install -m 644 deploy/tangram.service /etc/systemd/system/tangram.service
install -m 700 deploy/configure-feishu.sh /opt/tangram/configure-feishu.sh
chown -R root:root /opt/tangram
systemctl daemon-reload
systemctl enable --now tangram
sleep 2
systemctl is-active tangram
curl --fail --silent http://127.0.0.1:5177/api/health
printf '\n%s\n' '安装完成。下一步运行：bash /opt/tangram/configure-feishu.sh'
