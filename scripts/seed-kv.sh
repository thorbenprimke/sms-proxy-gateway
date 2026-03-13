#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$PROJECT_DIR/.env"

echo "=== SMS MCP Gateway — Add Client ==="
echo ""

# ── Load .env for KV namespace ID ──
if [[ -f "$ENV_FILE" ]]; then
  source "$ENV_FILE"
fi

if [[ -z "${CF_KV_ID:-}" ]]; then
  echo "No CF_KV_ID found in .env. Run ./scripts/deploy.sh first to create resources."
  exit 1
fi

# ── Prompt for client details ──

read -r -p "Client name (e.g. Roux / OpenClaw): " CLIENT_NAME
if [[ -z "$CLIENT_NAME" ]]; then
  echo "Client name is required."
  exit 1
fi

# Default client_id from name: lowercase, spaces to hyphens, strip special chars
DEFAULT_ID=$(echo "$CLIENT_NAME" | tr '[:upper:]' '[:lower:]' | tr ' /' '-' | sed 's/[^a-z0-9-]//g')
read -r -p "Client ID [$DEFAULT_ID]: " CLIENT_ID
CLIENT_ID="${CLIENT_ID:-$DEFAULT_ID}"

read -r -p "Phone number (E.164 format, e.g. +15551234567): " PHONE_NUMBER
if [[ ! "$PHONE_NUMBER" =~ ^\+[1-9][0-9]{1,14}$ ]]; then
  echo "Invalid E.164 phone number: $PHONE_NUMBER"
  exit 1
fi

read -r -p "Telnyx messaging profile ID: " MESSAGING_PROFILE_ID
if [[ -z "$MESSAGING_PROFILE_ID" ]]; then
  echo "Messaging profile ID is required."
  exit 1
fi

read -r -p "Webhook callback URL (where inbound messages are forwarded): " WEBHOOK_URL
if [[ -z "$WEBHOOK_URL" ]]; then
  echo "Webhook callback URL is required."
  exit 1
fi

# ── Generate secret ──

SECRET=$(openssl rand -hex 32)

# SHA-256 hash the secret (same algorithm as src/config/kv.ts)
SECRET_HASH=$(echo -n "$SECRET" | shasum -a 256 | cut -d' ' -f1)

CREATED_AT=$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")

# ── Build client config JSON ──

CLIENT_JSON=$(node -e "
console.log(JSON.stringify({
  client_id: '$CLIENT_ID',
  name: $(node -e "console.log(JSON.stringify('$CLIENT_NAME'))"),
  secret: '$SECRET',
  phone_number: '$PHONE_NUMBER',
  telnyx_messaging_profile_id: '$MESSAGING_PROFILE_ID',
  webhook_callback_url: '$WEBHOOK_URL',
  active: true,
  created_at: '$CREATED_AT'
}))
")

# ── Write to KV ──

echo ""
echo "→ Writing client config to KV..."
wrangler kv key put --namespace-id="$CF_KV_ID" "client:$CLIENT_ID" "$CLIENT_JSON"
echo "  ✓ client:$CLIENT_ID"

wrangler kv key put --namespace-id="$CF_KV_ID" "phone:$PHONE_NUMBER" "\"$CLIENT_ID\""
echo "  ✓ phone:$PHONE_NUMBER"

wrangler kv key put --namespace-id="$CF_KV_ID" "secret:$SECRET_HASH" "\"$CLIENT_ID\""
echo "  ✓ secret:$SECRET_HASH"

# ── Extract worker URL from deploy output or .env ──
WORKER_URL=""
# Try to get it from wrangler
WORKER_URL=$(wrangler deployments list --json 2>/dev/null | node -e "
  let d=''; process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    try {
      // Try to find URL in deployment metadata
      process.stdout.write('');
    } catch {}
  });
" 2>/dev/null || echo "")

# Fallback: construct from wrangler.jsonc name + subdomain
if [[ -z "$WORKER_URL" ]]; then
  WORKER_URL=$(wrangler whoami 2>&1 | grep -oE 'https://[^ ]+\.workers\.dev' | head -1 || echo "")
fi
if [[ -z "$WORKER_URL" ]]; then
  # Best effort: use the worker name from config
  WORKER_NAME=$(node -e "const c=require('$PROJECT_DIR/wrangler.jsonc');console.log(c.name||'')" 2>/dev/null || echo "sms-mcp-gateway")
  WORKER_URL="https://$WORKER_NAME.<account>.workers.dev"
fi

# ── Print summary ──

echo ""
echo "=========================================="
echo "  Client created successfully!"
echo "=========================================="
echo ""
echo "Client ID:    $CLIENT_ID"
echo "Client Name:  $CLIENT_NAME"
echo "Phone Number: $PHONE_NUMBER"
echo ""
echo "──────────────────────────────────────────"
echo "  GATEWAY SECRET (save this — shown once)"
echo "──────────────────────────────────────────"
echo ""
echo "  $SECRET"
echo ""
echo "──────────────────────────────────────────"
echo "  MCP Connection URL"
echo "──────────────────────────────────────────"
echo ""
echo "  $WORKER_URL/mcp?secret=$SECRET"
echo ""
echo "  Or for claude_desktop_config.json:"
echo ""
echo '  {'
echo '    "mcpServers": {'
echo "      \"$CLIENT_ID\": {"
echo "        \"url\": \"$WORKER_URL/mcp?secret=$SECRET\""
echo '      }'
echo '    }'
echo '  }'
echo ""
echo "──────────────────────────────────────────"
echo "  REST API Usage"
echo "──────────────────────────────────────────"
echo ""
echo "  curl -X POST $WORKER_URL/api/send \\"
echo "    -H 'Content-Type: application/json' \\"
echo "    -H 'Authorization: Bearer $SECRET' \\"
echo "    -d '{\"to\": \"+15551234567\", \"body\": \"Hello!\"}'"
echo ""
echo "──────────────────────────────────────────"
echo "  Telnyx Webhook URL"
echo "──────────────────────────────────────────"
echo ""
echo "  Set this in Telnyx Portal → Messaging → Profile:"
echo "  $WORKER_URL/webhook/telnyx"
echo ""
