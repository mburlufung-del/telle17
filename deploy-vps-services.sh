#!/usr/bin/env bash

# Safely build and start only the configured Telegram bots.
# This intentionally never removes containers, volumes, or database data.

set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if ! command -v docker >/dev/null 2>&1; then
  echo "❌ Docker is not installed."
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "❌ Docker Compose v2 is required (docker compose)."
  exit 1
fi

if [[ ! -f .env.docker ]]; then
  echo "❌ .env.docker is missing. Copy .env.docker.example and add your bot tokens."
  exit 1
fi

declare -a services=(postgres)
declare -a configured_bots=()

for bot_number in $(seq 1 17); do
  variable_name="BOT${bot_number}_TOKEN"
  token_value="$(
    awk -F= -v key="${variable_name}" '$1 == key { sub(/^[^=]*=/, ""); value = $0 } END { print value }' .env.docker
  )"
  token_value="${token_value//$'\r'/}"

  if [[ "$token_value" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]]; then
    services+=("bot${bot_number}")
    configured_bots+=("bot${bot_number}")
  else
    echo "Skipping bot${bot_number}: no valid token configured"
  fi
done

if (( ${#configured_bots[@]} == 0 )); then
  echo "❌ No valid bot tokens were found in .env.docker."
  exit 1
fi

echo "Configured bots: ${configured_bots[*]}"
echo "Building only the database and configured bot services..."
docker compose --env-file .env.docker build "${services[@]}"

echo "Starting the database and configured bot services..."
docker compose --env-file .env.docker up -d --no-build "${services[@]}"

echo "Checking PostgreSQL connectivity from the bot network..."
probe_service="${configured_bots[0]}"
if ! docker compose --env-file .env.docker run --rm --no-deps "$probe_service" \
  node -e 'const { Client } = require("pg"); const c = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 }); c.connect().then(() => c.query("SELECT 1")).then(() => c.end()).catch((e) => { console.error("Database connection failed:", e.message); process.exit(1); });'; then
  echo "❌ PostgreSQL is not reachable with the credentials configured for ${probe_service}."
  echo "   The postgres_data volume may have been initialized with different credentials."
  echo "   Update POSTGRES_USER, POSTGRES_PASSWORD, and POSTGRES_DB in .env.docker"
  echo "   to match the existing volume, then rerun this script."
  exit 1
fi

echo "Deployment status:"
docker compose --env-file .env.docker ps