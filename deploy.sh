#!/usr/bin/env bash
# Build and start the production stack, then block until every service is healthy.
set -euo pipefail

cd "$(dirname "$0")"

if [[ ! -f .env ]]; then
  echo "Error: .env not found. Copy .env.example to .env and fill in the required values." >&2
  exit 1
fi

# `set -a` exports every variable the .env file defines. Sourcing (rather than
# `export $(cat .env | xargs)`) handles quoted values, spaces and comments.
set -a
# shellcheck disable=SC1091
source .env
set +a

echo "Building and starting services..."
# --wait returns only once all services report healthy (or fails if one doesn't).
docker compose -f docker-compose.prod.yml up -d --build --wait --wait-timeout 180

docker compose -f docker-compose.prod.yml ps
echo "Deployment completed: all services healthy."
