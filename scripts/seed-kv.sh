#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$PROJECT_DIR/.env"
DEV_VARS="$PROJECT_DIR/.dev.vars"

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

# ── Get Telnyx API key ──
# Wrangler secrets are write-only (can't read values back), so we check .dev.vars
TELNYX_API_KEY=""
if [[ -f "$DEV_VARS" ]]; then
  TELNYX_API_KEY=$(grep -E '^TELNYX_API_KEY=' "$DEV_VARS" 2>/dev/null | cut -d'=' -f2- || echo "")
fi
if [[ -z "$TELNYX_API_KEY" ]] || [[ "$TELNYX_API_KEY" == "your_telnyx_api_key_here" ]]; then
  echo "Telnyx API key not found in .dev.vars"
  read -r -p "Telnyx API key (KEY...): " TELNYX_API_KEY
  if [[ -z "$TELNYX_API_KEY" ]]; then
    echo "Telnyx API key is required to look up phone numbers."
    exit 1
  fi
  # Save to .dev.vars so we don't have to ask again
  if [[ -f "$DEV_VARS" ]]; then
    sed -i.bak "s/^TELNYX_API_KEY=.*/TELNYX_API_KEY=$TELNYX_API_KEY/" "$DEV_VARS"
    rm -f "$DEV_VARS.bak"
  else
    echo "TELNYX_API_KEY=$TELNYX_API_KEY" > "$DEV_VARS"
  fi
  echo "  ✓ Saved to .dev.vars (used by wrangler dev + this script)"
fi

# ── Fetch phone numbers from Telnyx ──
echo "→ Fetching phone numbers from Telnyx..."

NUMBERS_JSON=$(curl -s --max-time 15 -H "Authorization: Bearer $TELNYX_API_KEY" \
  -H "Accept: application/json" \
  "https://api.telnyx.com/v2/phone_numbers?page%5Bsize%5D=100")

# Check for API error
if [[ -z "$NUMBERS_JSON" ]]; then
  echo "  No response from Telnyx API. Check your network connection."
  exit 1
fi

API_ERROR=$(echo "$NUMBERS_JSON" | node -e "
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    try {
      const r=JSON.parse(d);
      if(r.errors) console.log(r.errors[0].detail||r.errors[0].title||JSON.stringify(r.errors));
      else if(!r.data) console.log('Unexpected response: '+d.substring(0,200));
    } catch(e) { console.log('Invalid JSON: '+d.substring(0,200)); }
  });" 2>/dev/null || echo "Failed to parse response")

if [[ -n "$API_ERROR" ]]; then
  echo "  Telnyx API error: $API_ERROR"
  exit 1
fi

# ── Get already-used phone numbers from KV ──
echo "→ Checking existing clients in KV..."

EXISTING_PHONES=$(wrangler kv key list --namespace-id="$CF_KV_ID" --remote 2>/dev/null | node -e "
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    const keys=JSON.parse(d);
    const phones=keys.filter(k=>k.name.startsWith('phone:')).map(k=>k.name.replace('phone:',''));
    console.log(JSON.stringify(phones));
  });" 2>/dev/null || echo "[]")

# ── Build numbered list of phone numbers ──
PHONE_LIST=$(echo "$NUMBERS_JSON" | node -e "
  const existing = $EXISTING_PHONES;
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    const r=JSON.parse(d);
    const numbers=r.data
      .filter(n=>n.status==='active')
      .map(n=>({
        phone: n.phone_number,
        profile_id: n.messaging_profile_id || '',
        profile_name: n.messaging_profile_name || '',
        in_use: existing.includes(n.phone_number)
      }));
    if(numbers.length===0){
      console.log('NONE');
    } else {
      console.log(JSON.stringify(numbers));
    }
  });" 2>/dev/null)

if [[ "$PHONE_LIST" == "NONE" ]]; then
  echo "  No active phone numbers found in your Telnyx account."
  exit 1
fi

# ── Display phone numbers ──
TOTAL_COUNT=$(echo "$PHONE_LIST" | node -e "
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    const nums=JSON.parse(d);
    let i=1;
    for(const n of nums){
      const label = n.profile_name ? ' ('+n.profile_name+')' : '';
      const suffix = n.in_use ? ' ← currently configured' : '';
      console.error('  '+i+') '+n.phone+label+suffix);
      i++;
    }
    console.log(String(nums.length));
  });" 2>/dev/null)

echo ""
echo "Phone numbers:"
echo "$PHONE_LIST" | node -e "
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    const nums=JSON.parse(d);
    let i=1;
    for(const n of nums){
      const label = n.profile_name ? ' ('+n.profile_name+')' : '';
      const suffix = n.in_use ? ' ← currently configured' : '';
      console.log('  '+i+') '+n.phone+label+suffix);
      i++;
    }
  });" 2>/dev/null

echo ""
read -r -p "Select a number (1-$TOTAL_COUNT) [1]: " PHONE_CHOICE
PHONE_CHOICE="${PHONE_CHOICE:-1}"

# ── Extract selected number details ──
SELECTED=$(echo "$PHONE_LIST" | node -e "
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    const nums=JSON.parse(d);
    const idx=parseInt('$PHONE_CHOICE',10)-1;
    if(idx<0||idx>=nums.length){
      console.log('INVALID');
    } else {
      console.log(JSON.stringify(nums[idx]));
    }
  });" 2>/dev/null)

if [[ "$SELECTED" == "INVALID" ]]; then
  echo "Invalid selection."
  exit 1
fi

PHONE_NUMBER=$(echo "$SELECTED" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.parse(d).phone))")
MESSAGING_PROFILE_ID=$(echo "$SELECTED" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.parse(d).profile_id))")
PROFILE_NAME=$(echo "$SELECTED" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.parse(d).profile_name))")
IS_IN_USE=$(echo "$SELECTED" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.parse(d).in_use))")

echo ""
echo "  Selected: $PHONE_NUMBER"
if [[ -n "$PROFILE_NAME" ]]; then
  echo "  Messaging profile: $PROFILE_NAME ($MESSAGING_PROFILE_ID)"
else
  echo "  Messaging profile: $MESSAGING_PROFILE_ID"
fi

# ── Check if this number is already configured ──
OLD_CLIENT_ID=""
OLD_SECRET_HASH=""
if [[ "$IS_IN_USE" == "true" ]]; then
  OLD_CLIENT_ID=$(wrangler kv key get --namespace-id="$CF_KV_ID" --remote "phone:$PHONE_NUMBER" 2>/dev/null | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{console.log(JSON.parse(d))}catch(e){console.log(d.trim())}})" 2>/dev/null || echo "")
  OLD_CLIENT_JSON=""
  if [[ -n "$OLD_CLIENT_ID" ]]; then
    OLD_CLIENT_JSON=$(wrangler kv key get --namespace-id="$CF_KV_ID" --remote "client:$OLD_CLIENT_ID" 2>/dev/null || echo "")
  fi
  OLD_CLIENT_NAME=""
  OLD_WEBHOOK=""
  if [[ -n "$OLD_CLIENT_JSON" ]]; then
    OLD_CLIENT_NAME=$(echo "$OLD_CLIENT_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const c=JSON.parse(d);console.log(c.name)}catch(e){console.log('')}})" 2>/dev/null || echo "")
    OLD_WEBHOOK=$(echo "$OLD_CLIENT_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const c=JSON.parse(d);console.log(c.webhook_callback_url||'(none)')}catch(e){console.log('')}})" 2>/dev/null || echo "")
    OLD_SECRET_HASH=$(echo "$OLD_CLIENT_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const c=JSON.parse(d);const s=c.secret;const crypto=require('crypto');console.log(crypto.createHash('sha256').update(s).digest('hex'))}catch(e){console.log('')}})" 2>/dev/null || echo "")
  fi
  echo ""
  echo "  ⚠ This number is already configured:"
  echo "    Client:  ${OLD_CLIENT_NAME:-$OLD_CLIENT_ID}"
  echo "    Webhook: ${OLD_WEBHOOK:-(none)}"
  echo ""
  echo "  Continuing will overwrite this config with a new secret."
  read -r -p "  Overwrite? [y/N] " OVERWRITE
  if [[ "${OVERWRITE,,}" != "y" ]]; then
    echo "  Aborted."
    exit 0
  fi
fi

if [[ -z "$MESSAGING_PROFILE_ID" ]]; then
  echo ""
  echo "  ⚠ This number has no messaging profile assigned in Telnyx."
  echo "    Assign one at: https://portal.telnyx.com/#/app/messaging"
  read -r -p "  Enter messaging profile ID manually: " MESSAGING_PROFILE_ID
  if [[ -z "$MESSAGING_PROFILE_ID" ]]; then
    echo "  Messaging profile ID is required."
    exit 1
  fi
fi

# ── Prompt for client details ──
echo ""
read -r -p "Client name (e.g. OpenClaw / Dreamer): " CLIENT_NAME
if [[ -z "$CLIENT_NAME" ]]; then
  echo "Client name is required."
  exit 1
fi

# Auto-derive client ID from name
CLIENT_ID=$(echo "$CLIENT_NAME" | tr '[:upper:]' '[:lower:]' | tr ' /' '-' | sed 's/[^a-z0-9-]//g')
echo "  Client ID: $CLIENT_ID"

read -r -p "Webhook callback URL (where inbound messages are forwarded, or leave empty): " WEBHOOK_URL

# ── Generate secret ──
SECRET=$(openssl rand -hex 32)

# SHA-256 hash the secret (same algorithm as src/config/kv.ts)
SECRET_HASH=$(echo -n "$SECRET" | shasum -a 256 | cut -d' ' -f1)

CREATED_AT=$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")

# ── Build client config JSON ──
CLIENT_JSON=$(node -e "
  console.log(JSON.stringify({
    client_id: process.argv[1],
    name: process.argv[2],
    secret: process.argv[3],
    phone_number: process.argv[4],
    telnyx_messaging_profile_id: process.argv[5],
    webhook_callback_url: process.argv[6] || '',
    active: true,
    created_at: process.argv[7]
  }));
" "$CLIENT_ID" "$CLIENT_NAME" "$SECRET" "$PHONE_NUMBER" "$MESSAGING_PROFILE_ID" "$WEBHOOK_URL" "$CREATED_AT")

# ── Clean up old entries if overwriting ──
if [[ -n "$OLD_CLIENT_ID" ]]; then
  echo ""
  echo "→ Removing old client entries..."
  if [[ -n "$OLD_SECRET_HASH" ]]; then
    echo "y" | wrangler kv key delete --namespace-id="$CF_KV_ID" --remote "secret:$OLD_SECRET_HASH" 2>/dev/null || true
    echo "  ✓ Removed old secret"
  fi
  if [[ "$OLD_CLIENT_ID" != "$CLIENT_ID" ]]; then
    echo "y" | wrangler kv key delete --namespace-id="$CF_KV_ID" --remote "client:$OLD_CLIENT_ID" 2>/dev/null || true
    echo "  ✓ Removed old client:$OLD_CLIENT_ID"
  fi
fi

# ── Write to KV ──
echo ""
echo "→ Writing client config to KV..."
wrangler kv key put --namespace-id="$CF_KV_ID" --remote "client:$CLIENT_ID" "$CLIENT_JSON"
echo "  ✓ client:$CLIENT_ID"

wrangler kv key put --namespace-id="$CF_KV_ID" --remote "phone:$PHONE_NUMBER" "\"$CLIENT_ID\""
echo "  ✓ phone:$PHONE_NUMBER"

wrangler kv key put --namespace-id="$CF_KV_ID" --remote "secret:$SECRET_HASH" "\"$CLIENT_ID\""
echo "  ✓ secret:$SECRET_HASH"

# ── Get worker URL from .env (saved by deploy.sh) ──
WORKER_URL="${CF_WORKER_URL:-}"
if [[ -z "$WORKER_URL" ]]; then
  WORKER_URL="https://sms-proxy-gateway.<your-subdomain>.workers.dev"
  echo "  ⚠ Worker URL not found in .env. Run ./scripts/deploy.sh first to capture it."
  echo "  Using placeholder: $WORKER_URL"
fi

# ── Print summary ──
echo ""
echo "=========================================="
echo "  Client created successfully!"
echo "=========================================="
echo ""
echo "  Client:  $CLIENT_NAME ($CLIENT_ID)"
echo "  Phone:   $PHONE_NUMBER"
echo "  Profile: ${PROFILE_NAME:-$MESSAGING_PROFILE_ID}"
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
echo "  For claude_desktop_config.json:"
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
echo "  REST API"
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
echo "  Set this in Telnyx Portal → Messaging → Profile → Webhook URL:"
echo "  $WORKER_URL/webhook/telnyx"
echo ""
