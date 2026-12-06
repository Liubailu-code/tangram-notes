#!/usr/bin/env bash
set -euo pipefail

route="${1:-lite}"
if [[ "$route" != "lite" && "$route" != "full" ]]; then
  echo "usage: $0 [lite|full]" >&2
  exit 2
fi

if [[ ! -f .env ]]; then
  cp .env.example .env
fi

python_bin="${PYTHON:-python3}"
if command -v openssl >/dev/null 2>&1; then
  secret() { openssl rand -hex 24; }
else
  secret() { "$python_bin" -c 'import secrets; print(secrets.token_hex(24))'; }
fi

set_env() {
  key="$1"
  value="$2"
  if grep -qE "^${key}=" .env; then
    sed -i.bak -E "s#^${key}=.*#${key}=${value}#" .env
  else
    printf '\n%s=%s\n' "$key" "$value" >> .env
  fi
}

set_env INTERNAL_API_TOKEN "$(secret)"
set_env GATEWAY_API_TOKEN "$(secret)"
set_env ASTRBOT_CALLBACK_TOKEN "$(secret)"

if [[ "$route" == "lite" ]]; then
  compose=(docker compose -f deploy/compose.lite.yml)
else
  compose=(docker compose -f deploy/compose.full.yml)
fi

echo "Generated .env and selected the $route deployment route."
printf 'Start with: '
printf '%q ' "${compose[@]}" up -d
echo
