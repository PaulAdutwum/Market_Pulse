#!/usr/bin/env bash
# Run backend, ai-service and frontend directly on the host (hot reload, no Docker
# for app code). Datastores still need to be running, e.g.:
#   docker compose up -d postgres mongo redis
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SESSION_NAME="market-pulse"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

BACKEND_CMD="cd '$ROOT/backend' && npm run start:dev"
AI_CMD="cd '$ROOT/ai-service' && python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload"
FRONTEND_CMD="cd '$ROOT/frontend' && npm run dev"

echo -e "${GREEN}Starting Market Pulse services...${NC}"

if ! command -v tmux &>/dev/null; then
  echo -e "${YELLOW}tmux not found; starting services as background jobs.${NC}"
  # Each service runs in its own subshell so one `cd` cannot affect the others.
  (eval "$BACKEND_CMD") &
  (eval "$AI_CMD") &
  (eval "$FRONTEND_CMD") &
  trap 'kill $(jobs -p) 2>/dev/null' INT TERM EXIT
  echo -e "${GREEN}All services started. Press Ctrl+C to stop them.${NC}"
  wait
  exit 0
fi

if tmux has-session -t "$SESSION_NAME" 2>/dev/null; then
  echo -e "${YELLOW}Session $SESSION_NAME already exists; replacing it.${NC}"
  tmux kill-session -t "$SESSION_NAME"
fi

tmux new-session -d -s "$SESSION_NAME" -n backend
tmux new-window -t "$SESSION_NAME:1" -n ai-service
tmux new-window -t "$SESSION_NAME:2" -n frontend

tmux send-keys -t "$SESSION_NAME:0" "$BACKEND_CMD" C-m
tmux send-keys -t "$SESSION_NAME:1" "$AI_CMD" C-m
tmux send-keys -t "$SESSION_NAME:2" "$FRONTEND_CMD" C-m

echo -e "${GREEN}Services running in tmux session '$SESSION_NAME'.${NC}"
echo -e "${YELLOW}Ctrl+B then 0/1/2 switches windows (backend / ai-service / frontend); Ctrl+B then D detaches.${NC}"
tmux attach-session -t "$SESSION_NAME"
