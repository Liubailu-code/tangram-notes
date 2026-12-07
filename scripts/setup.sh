#!/usr/bin/env bash
set -euo pipefail

# Usage: ./scripts/setup.sh [lite|full]. With no argument, ask once when run
# interactively and default to Lite in automation.
route="${1:-}"
if [[ -z "$route" && -t 0 ]]; then
  printf 'Deployment route [lite/full] (lite): '
  read -r route
fi
route="${route:-lite}"
if [[ "$route" != "lite" && "$route" != "full" ]]; then
  echo "usage: $0 [lite|full]" >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
template=".env.${route}.example"
[[ -f "$template" ]] || { echo "missing $template" >&2; exit 1; }
if [[ ! -f .env ]]; then
  cp "$template" .env
fi

python_bin="${PYTHON:-python3}"
if command -v openssl >/dev/null 2>&1; then
  secret() { openssl rand -hex 24; }
else
  secret() { "$python_bin" -c 'import secrets; print(secrets.token_hex(24))'; }
fi

set_env() {
  local key="$1" value="$2" escaped
  escaped=$(printf '%s' "$value" | sed 's/[&\\]/\\&/g')
  if grep -qE "^${key}=" .env; then
    sed -i.bak -E "s#^${key}=.*#${key}=${escaped}#" .env
    rm -f .env.bak
  else
    printf '\n%s=%s\n' "$key" "$value" >> .env
  fi
}

if [[ "$route" == lite ]]; then
  set_env INTERNAL_API_TOKEN "$(secret)"
  set_env GATEWAY_API_TOKEN "$(secret)"
  set_env ASTRBOT_CALLBACK_TOKEN "$(secret)"
  if [[ -t 0 ]]; then
    printf 'Markdown vault directory (./data/vault): '
    read -r vault_path
    set_env MARKDOWN_VAULT_HOST_PATH "${vault_path:-./data/vault}"
    printf 'AI base URL (blank disables AI): '
    read -r ai_url
    if [[ -n "$ai_url" ]]; then
      printf 'AI API key: '; read -r ai_key
      printf 'AI model: '; read -r ai_model
      set_env AI_BASE_URL "$ai_url"
      set_env AI_API_KEY "$ai_key"
      set_env AI_MODEL "$ai_model"
    fi
  fi
  mkdir -p "$(grep '^MARKDOWN_VAULT_HOST_PATH=' .env | cut -d= -f2-)" data/agent-lite
  compose=(docker compose -f deploy/compose.lite.yml)
else
  for key in SIYUAN_ACCESS_AUTH_CODE SIYUAN_API_TOKEN POSTGRES_PASSWORD REDIS_PASSWORD INTERNAL_API_TOKEN GATEWAY_API_TOKEN ASTRBOT_CALLBACK_TOKEN; do
    set_env "$key" "$(secret)"
  done
  mkdir -p data/postgres data/redis data/siyuan/workspace data/agent-spool
  compose=(docker compose -f deploy/compose.full.yml)
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker was not found. Install Docker Desktop/Engine, then run:" >&2
else
  "${compose[@]}" config --quiet
fi
printf 'Start with: '
printf '%q ' "${compose[@]}"
printf 'up -d\n'
echo 'Console: http://127.0.0.1:8000/console'
