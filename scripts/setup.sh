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

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
umask 077
template=".env.${route}.example"
[[ -f "$template" ]] || { echo "missing $template" >&2; exit 1; }
fresh=0
if [[ ! -f .env ]]; then
  cp "$template" .env
  fresh=1
fi

python_bin="${PYTHON:-python3}"
if command -v openssl >/dev/null 2>&1; then
  secret() { openssl rand -hex 24; }
else
  secret() { "$python_bin" -c 'import secrets; print(secrets.token_hex(24))'; }
fi

set_env() {
  local key="$1" value="$2" escaped temporary
  escaped=$(printf '%s' "$value" | sed 's/[&#\\]/\\&/g')
  if grep -qE "^${key}=" .env; then
    temporary=$(mktemp .env.tmp.XXXXXX)
    sed -E "s#^${key}=.*#${key}=${escaped}#" .env > "$temporary"
    mv "$temporary" .env
  else
    printf '\n%s=%s\n' "$key" "$value" >> .env
  fi
}

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
ensure_secret() {
  local current
  current=$(env_value "$1")
  if [[ -z "$current" || "$current" == CHANGE_ME ]]; then
    set_env "$1" "$(secret)"
  fi
}

prepare_lite_dirs() {
  local vault_path uid gid path
  vault_path=$(env_value MARKDOWN_VAULT_HOST_PATH)
  vault_path=${vault_path:-./data/vault}
  if [[ "$(uname -s)" != Linux ]]; then
    mkdir -p -- "$vault_path" data/agent-lite
    return
  fi
  # Keep explicit IDs. A file produced by configure.py may lack both keys.
  uid=$(env_value NOTE_AGENT_UID)
  gid=$(env_value NOTE_AGENT_GID)
  if [[ -z "$uid" ]]; then
    uid=$(id -u)
    [[ "$uid" != 0 ]] || uid=${SUDO_UID:-10001}
    set_env NOTE_AGENT_UID "$uid"
  fi
  if [[ -z "$gid" ]]; then
    gid=$(id -g)
    [[ "$gid" != 0 ]] || gid=${SUDO_GID:-10001}
    set_env NOTE_AGENT_GID "$gid"
  fi
  if [[ ! "$uid:$gid" =~ ^[0-9]+:[0-9]+$ ]]; then
    echo 'NOTE_AGENT_UID and NOTE_AGENT_GID must be numeric IDs.' >&2
    return 1
  fi
  for path in "$vault_path" data/agent-lite; do
    [[ ! -d "$path" ]] || continue
    mkdir -p -- "$path"
    if [[ "$(id -u)" == 0 ]]; then
      chown -h -- "$uid:$gid" "$path"
    fi
  done
}

prepare_full_dirs() {
  mkdir -p data/postgres data/redis data/astrbot
  for path in data/siyuan/workspace data/napcat/qq data/napcat/config; do
    mkdir -p -- "$path"
    [[ "$(uname -s)" == Linux ]] || continue
    physical=$(cd "$path" && pwd -P)
    if [[ "$physical" != "$root/$path" ]]; then
      printf 'Refusing to change ownership through a link: %s\n' "$path" >&2
      return 1
    fi
    [[ "$(stat -c '%u:%g' -- "$path")" == "$owner" ]] && continue
    if [[ "$(id -u)" == 0 ]]; then
      chown -h -- "$owner" "$physical"
    elif ! command -v sudo >/dev/null 2>&1 || ! sudo -n chown -h -- "$owner" "$physical"; then
      printf 'Set the directory owner, then rerun setup: sudo chown %q %q\n' "$owner" "$path" >&2
      return 1
    fi
  done
}

if [[ "$route" == lite ]]; then
  for key in INTERNAL_API_TOKEN GATEWAY_API_TOKEN ASTRBOT_CALLBACK_TOKEN; do
    ensure_secret "$key"
  done
  if [[ -t 0 ]]; then
    printf 'Markdown vault directory (blank keeps the current path or ./data/vault): '
    read -r vault_path
    if [[ -n "$vault_path" ]]; then
      set_env MARKDOWN_VAULT_HOST_PATH "$vault_path"
    fi
    printf 'AI base URL (blank keeps the current setting): '
    read -r ai_url
    if [[ -n "$ai_url" ]]; then
      printf 'AI API key: '; read -rs ai_key; printf '\n'
      printf 'AI model: '; read -r ai_model
      set_env AI_BASE_URL "$ai_url"
      set_env AI_API_KEY "$ai_key"
      set_env AI_MODEL "$ai_model"
    fi
  fi
  prepare_lite_dirs
  compose=(docker compose)
  start=(up -d)
else
  for key in SIYUAN_ACCESS_AUTH_CODE POSTGRES_PASSWORD REDIS_PASSWORD INTERNAL_API_TOKEN GATEWAY_API_TOKEN ASTRBOT_CALLBACK_TOKEN; do
    ensure_secret "$key"
  done
  placeholders="^[[:space:]]*[[:alnum:]_]+[[:space:]]*=[[:space:]]*(\"CHANGE_ME\"|'CHANGE_ME'|CHANGE_ME)[[:space:]]*(#.*)?$"
  if grep -qiE "$placeholders" .env; then
    echo 'Replace remaining CHANGE_ME placeholders in .env before starting Full.' >&2
    exit 1
  fi
  if [[ "$fresh" == 1 && "$(uname -s)" == Linux ]]; then
    if [[ "$(id -u)" != 0 ]]; then
      set_env PUID "$(id -u)"
      set_env PGID "$(id -g)"
    elif [[ -n "${SUDO_UID:-}" && -n "${SUDO_GID:-}" ]]; then
      set_env PUID "$SUDO_UID"
      set_env PGID "$SUDO_GID"
    fi
  fi
  uid=$(env_value PUID)
  gid=$(env_value PGID)
  owner="${uid:-1000}:${gid:-1000}"
  if [[ ! "$owner" =~ ^[0-9]+:[0-9]+$ ]]; then
    echo 'PUID and PGID must be numeric IDs.' >&2
    exit 1
  fi
  prepare_full_dirs
  compose=(docker compose -f deploy/compose.full.yml)
  start=(up -d --build local-ingress agent-worker)
  if [[ "$(env_value NOTE_SINK)" != markdown_vault ]]; then
    if [[ -z "$(env_value SIYUAN_API_TOKEN)" ]]; then
      start=(up -d postgres redis siyuan local-ingress)
      echo 'Set SIYUAN_API_TOKEN in .env after opening http://127.0.0.1:6806/, then rerun setup.sh full.'
    elif [[ -z "$(env_value SIYUAN_BASE_URL)" || "$(env_value SIYUAN_BASE_URL)" == http://siyuan:6806 ]]; then
      start+=(siyuan)
    fi
  fi
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker was not found. Install Docker Desktop/Engine, then run:" >&2
else
  "${compose[@]}" config --quiet
fi
printf 'Start with: '
printf '%q ' "${compose[@]}" "${start[@]}"
printf '\n'
if [[ "$route" == lite || " ${start[*]} " == *" agent-worker "* ]]; then
  echo 'Console: http://127.0.0.1:8000/console'
fi
