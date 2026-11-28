#!/usr/bin/env bash
set -euo pipefail
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg >/tmp/tangram-ffmpeg-install.log 2>&1
python3 -m pip install --index-url https://pypi.org/simple --target /opt/tangram/media-tools --only-binary=:all: --disable-pip-version-check --no-cache-dir --timeout 30 yt-dlp
cat >/usr/local/bin/yt-dlp <<'SH'
#!/bin/sh
PYTHONPATH=/opt/tangram/media-tools exec /usr/bin/python3 -m yt_dlp "$@"
SH
chmod 755 /usr/local/bin/yt-dlp
/usr/local/bin/yt-dlp --version
ffmpeg -version | head -n 1
