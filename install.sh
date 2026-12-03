#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Alpha Autonomous Client V3 — One-Line Installer & Upgrader
# Usage: curl -fsSL https://alpha.measmony.me/install.sh | bash
# ==============================================================================

REPO_URL="${ALPHA_V3_REPO:-https://github.com/Measmonysuon/alpha_autonomouse_v3.git}"
INSTALL_DIR="${ALPHA_V3_DIR:-$HOME/alpha-client-v3}"
BRANCH="${ALPHA_V3_BRANCH:-main}"
MODE="${ALPHA_V3_MODE:-auto}"      # auto | docker | node
PORT="${ALPHA_V3_PORT:-5050}"
UPGRADE_ONLY=0
NO_START=0

log()  { printf "\033[1;36m[alpha-v3]\033[0m %s\n" "$*"; }
ok()   { printf "\033[1;32m[ok]\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m[warn]\033[0m %s\n" "$*"; }
err()  { printf "\033[1;31m[error]\033[0m %s\n" "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Alpha Autonomous Client V3 Installer

Usage:
  curl -fsSL https://alpha.measmony.me/install.sh | bash
  curl -fsSL https://alpha.measmony.me/install.sh | bash -s -- [options]

Options:
  --dir <path>      Install directory (default: \$HOME/alpha-client-v3)
  --mode <mode>     Runtime mode: auto | docker | node (default: auto)
  --port <port>     Host dashboard port (default: 5050)
  --branch <name>   Git branch to install (default: main)
  --upgrade         Pull latest code without overwriting .env or data/
  --no-start        Clone/configure only; do not start service
  -h, --help        Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)      INSTALL_DIR="${2:?missing --dir value}"; shift 2 ;;
    --mode)     MODE="${2:?missing --mode value}"; shift 2 ;;
    --port)     PORT="${2:?missing --port value}"; shift 2 ;;
    --branch)   BRANCH="${2:?missing --branch value}"; shift 2 ;;
    --upgrade)  UPGRADE_ONLY=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help)  usage; exit 0 ;;
    *)          err "Unknown option: $1 (use --help)" ;;
  esac
done

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"
log "Detected platform: ${OS_NAME} (${ARCH_NAME})"

command -v git >/dev/null 2>&1 || err "git is required. Install git and re-run."
command -v curl >/dev/null 2>&1 || err "curl is required. Install curl and re-run."

# Determine runtime mode
if [ "$MODE" = "auto" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    MODE="docker"
  elif command -v node >/dev/null 2>&1; then
    MODE="node"
  else
    err "Neither running Docker daemon nor Node.js >= 20 found. Install Docker Desktop / Engine or Node.js 20+ and re-run."
  fi
fi

if [ "$MODE" = "docker" ]; then
  command -v docker >/dev/null 2>&1 || err "docker not found."
  docker info >/dev/null 2>&1 || err "Docker daemon is not running. Start Docker and re-run."
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD="docker compose"
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD="docker-compose"
  else
    err "docker compose plugin is required."
  fi
elif [ "$MODE" = "node" ]; then
  command -v node >/dev/null 2>&1 || err "Node.js 20+ not found."
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
  [ "$NODE_MAJOR" -ge 20 ] || err "Node.js >= 20 required (found v$(node -v))."
  command -v npm >/dev/null 2>&1 || err "npm is required."
else
  err "Invalid --mode '$MODE'. Use auto, docker, or node."
fi

log "Runtime mode: ${MODE} | Install dir: ${INSTALL_DIR} | Port: ${PORT}"

# Clone or safely update repository (preserving .env and data/)
if [ -d "$INSTALL_DIR/.git" ]; then
  log "Existing installation found at ${INSTALL_DIR}; updating branch '${BRANCH}'..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH" --depth 1
  if git -C "$INSTALL_DIR" diff --quiet && git -C "$INSTALL_DIR" diff --cached --quiet; then
    git -C "$INSTALL_DIR" checkout "$BRANCH"
    git -C "$INSTALL_DIR" reset --hard "origin/${BRANCH}"
  else
    warn "Local git changes detected in ${INSTALL_DIR}; stashing before pull..."
    git -C "$INSTALL_DIR" stash push -m "alpha-v3-installer-$(date +%s)" >/dev/null || true
    git -C "$INSTALL_DIR" checkout "$BRANCH"
    git -C "$INSTALL_DIR" reset --hard "origin/${BRANCH}"
  fi
  ok "Repository updated (preserved .env and data/)."
else
  [ "$UPGRADE_ONLY" -eq 0 ] || err "Cannot --upgrade: ${INSTALL_DIR} is not an existing git install."
  log "Cloning ${REPO_URL} into ${INSTALL_DIR}..."
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  ok "Repository cloned."
fi

cd "$INSTALL_DIR"
mkdir -p data logs data/candles

# Bootstrap .env without overwriting existing user config
if [ ! -f .env ]; then
  if [ -f .env.example ]; then
    cp .env.example .env
    ok "Created .env from .env.example"
  else
    touch .env
    warn "Created empty .env (.env.example not found)"
  fi
else
  ok "Existing .env preserved."
fi

if [ "$NO_START" -eq 1 ]; then
  ok "Setup complete (--no-start). Edit ${INSTALL_DIR}/.env and start when ready."
  exit 0
fi

# Launch Client V3
if [ "$MODE" = "docker" ]; then
  log "Building and starting alpha-client-v3 via ${COMPOSE_CMD}..."
  if [ "$PORT" != "5050" ]; then
    warn "Custom --port ${PORT} requested; update ports mapping in docker-compose.yml if not using 5050."
  fi
  $COMPOSE_CMD up -d --build
else
  log "Installing npm dependencies and building TypeScript..."
  npm ci --no-audit --no-fund
  npm run build
  if command -v pm2 >/dev/null 2>&1; then
    HEALTH_PORT="$PORT" pm2 start dist/index.js --name alpha-client-v3 --update-env || \
      HEALTH_PORT="$PORT" pm2 restart alpha-client-v3 --update-env
  else
    warn "Starting in background via nohup (install pm2 for process supervision)."
    nohup env HEALTH_PORT="$PORT" node dist/index.js > logs/stdout.log 2>&1 &
  fi
fi

# Health verification
log "Waiting for Client V3 health check on http://127.0.0.1:${PORT}/health ..."
READY=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1 || \
     curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 2
done

echo ""
if [ "$READY" -eq 1 ]; then
  ok "Alpha Autonomous Client V3 is LIVE!"
else
  warn "Container/process started, but health endpoint did not respond within 60s yet."
  warn "Check logs with: cd ${INSTALL_DIR} && ${COMPOSE_CMD:-docker compose} logs -f"
fi

cat <<EOF
================================================================
  Dashboard URL : http://localhost:${PORT}
  Install Path  : ${INSTALL_DIR}
  Config File   : ${INSTALL_DIR}/.env
  Docs          : https://alpha.measmony.me/doc
================================================================
Next steps:
  1. Open http://localhost:${PORT} and complete the Decibel / AI onboarding wizard.
  2. Fund your delegate wallet with >= 0.05 APT for Aptos mainnet gas.
  3. Upgrade anytime:
     curl -fsSL https://alpha.measmony.me/install.sh | bash -s -- --upgrade
EOF
