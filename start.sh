#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Hospitality Analytics — launcher
# Usage:  ./start.sh [port]
# Default port: 8082
# ─────────────────────────────────────────────────────────────

set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UI_PORT="${1:-8082}"

echo ""
echo "╔══════════════════════════════════════════════════════╗"
echo "║         Hospitality Analytics — Starting up         ║"
echo "╚══════════════════════════════════════════════════════╝"
echo ""

# ── Activate Python venv ─────────────────────────────────────
# Use local venv if present, otherwise fall back to cbi-index-agent venv
if [ -f "$DIR/venv/bin/activate" ]; then
  echo "▶  Using local venv…"
  source "$DIR/venv/bin/activate"
elif [ -f "$HOME/cbi-index-agent/venv/bin/activate" ]; then
  echo "▶  Using cbi-index-agent venv…"
  source "$HOME/cbi-index-agent/venv/bin/activate"
else
  echo "⚠️  No venv found. Creating one from requirements.txt…"
  python3 -m venv "$DIR/venv"
  source "$DIR/venv/bin/activate"
  pip install -q -r "$DIR/requirements.txt"
  echo "✅  venv created."
fi

# ── Load .env if present ─────────────────────────────────────
if [ -f "$DIR/.env" ]; then
  set -o allexport
  source "$DIR/.env"
  set +o allexport
fi

# ── Cleanup on exit ──────────────────────────────────────────
cleanup() {
  echo ""
  echo "Shutting down…"
  kill "$UI_PID" 2>/dev/null || true
  exit 0
}
trap cleanup INT TERM

# ── Start server ─────────────────────────────────────────────
echo "▶  Starting server on http://localhost:$UI_PORT …"
cd "$DIR"
python3 server.py "$UI_PORT" &
UI_PID=$!

sleep 1

echo ""
echo "✅  Hospitality Analytics → http://localhost:$UI_PORT"
echo "    BigQuery table : hale-mode-180502.Hospitality_Analytics.td_hospitality_analytics"

if [ -n "$TD_API_KEY" ]; then
  _td_db="${TD_DATABASE:-td_consumption_layer}"
  _td_ep="${TD_ENDPOINT:-api.treasuredata.com}"
  echo "    TD database    : $_td_db  (endpoint: $_td_ep)"
else
  echo "    TD             : ⚠️  TD_API_KEY not set — /api/td/* endpoints disabled"
  echo "                     Add TD_API_KEY=<key> to .env or export it before starting"
fi
echo ""
echo "Press Ctrl+C to stop."
echo ""
open "http://localhost:$UI_PORT"

wait
