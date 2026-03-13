#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$PROJECT_DIR/.env"
WRANGLER_CONFIG="$PROJECT_DIR/wrangler.jsonc"

echo "=== SMS MCP Gateway Deploy ==="
echo ""

# ── Step 0: Ensure Cloudflare resources exist ──

setup_resources() {
  local needs_save=false

  # Load existing .env if present
  if [[ -f "$ENV_FILE" ]]; then
    source "$ENV_FILE"
  fi

  # Create or look up D1 database
  if [[ -z "${CF_D1_ID:-}" ]]; then
    echo "→ Creating D1 database..."
    local d1_output
    d1_output=$(wrangler d1 create sms-mcp-gateway-db 2>&1) || {
      # Database may already exist — try to list it
      echo "  Database may already exist, looking it up..."
      d1_output=$(wrangler d1 list --json 2>&1)
      CF_D1_ID=$(echo "$d1_output" | node -e "
        let d=''; process.stdin.on('data',c=>d+=c);
        process.stdin.on('end',()=>{
          const dbs=JSON.parse(d);
          const db=dbs.find(x=>x.name==='sms-mcp-gateway-db');
          console.log(db?db.uuid:'');
        });" 2>/dev/null)
    }
    if [[ -z "${CF_D1_ID:-}" ]]; then
      CF_D1_ID=$(echo "$d1_output" | grep -oP '"database_id":\s*"\K[^"]+' || echo "")
      if [[ -z "$CF_D1_ID" ]]; then
        CF_D1_ID=$(echo "$d1_output" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1 || echo "")
      fi
    fi
    if [[ -z "$CF_D1_ID" ]]; then
      echo "  ✘ Failed to create or find D1 database. Create it manually:"
      echo "    wrangler d1 create sms-mcp-gateway-db"
      echo "    Then add CF_D1_ID=<uuid> to .env"
      exit 1
    fi
    echo "  ✓ D1 database ID: $CF_D1_ID"
    needs_save=true
  else
    echo "→ D1 database ID: $CF_D1_ID (from .env)"
  fi

  # Create or look up KV namespace
  if [[ -z "${CF_KV_ID:-}" ]]; then
    echo "→ Creating KV namespace..."
    local kv_output
    kv_output=$(wrangler kv namespace create CONFIG 2>&1) || {
      echo "  KV namespace may already exist, looking it up..."
      kv_output=$(wrangler kv namespace list --json 2>&1)
      CF_KV_ID=$(echo "$kv_output" | node -e "
        let d=''; process.stdin.on('data',c=>d+=c);
        process.stdin.on('end',()=>{
          const ns=JSON.parse(d);
          const found=ns.find(x=>x.title.includes('CONFIG'));
          console.log(found?found.id:'');
        });" 2>/dev/null)
    }
    if [[ -z "${CF_KV_ID:-}" ]]; then
      CF_KV_ID=$(echo "$kv_output" | grep -oP '"id":\s*"\K[^"]+' | head -1 || echo "")
      if [[ -z "$CF_KV_ID" ]]; then
        CF_KV_ID=$(echo "$kv_output" | grep -oE '[0-9a-f]{32}' | head -1 || echo "")
      fi
    fi
    if [[ -z "$CF_KV_ID" ]]; then
      echo "  ✘ Failed to create or find KV namespace. Create it manually:"
      echo "    wrangler kv namespace create CONFIG"
      echo "    Then add CF_KV_ID=<id> to .env"
      exit 1
    fi
    echo "  ✓ KV namespace ID: $CF_KV_ID"
    needs_save=true
  else
    echo "→ KV namespace ID: $CF_KV_ID (from .env)"
  fi

  # Save to .env if new values were created
  if [[ "$needs_save" == "true" ]]; then
    cat > "$ENV_FILE" <<ENVEOF
# Cloudflare resource IDs (created by deploy script)
# These are account-specific and not committed to git
CF_KV_ID=$CF_KV_ID
CF_D1_ID=$CF_D1_ID
ENVEOF
    echo "  ✓ Saved resource IDs to .env"
  fi

  # Patch wrangler.jsonc with real IDs
  echo "→ Patching wrangler.jsonc with resource IDs..."
  if command -v sed &>/dev/null; then
    sed -i.bak "s/PLACEHOLDER_KV_ID/$CF_KV_ID/g" "$WRANGLER_CONFIG"
    sed -i.bak "s/PLACEHOLDER_D1_ID/$CF_D1_ID/g" "$WRANGLER_CONFIG"
    rm -f "$WRANGLER_CONFIG.bak"
  else
    echo "  ✘ sed not available. Manually replace PLACEHOLDER_KV_ID and PLACEHOLDER_D1_ID in wrangler.jsonc"
    exit 1
  fi
  echo "  ✓ wrangler.jsonc patched"
}

# Restore placeholders in wrangler.jsonc (called on exit)
restore_placeholders() {
  if [[ -f "$ENV_FILE" ]]; then
    source "$ENV_FILE"
    if [[ -n "${CF_KV_ID:-}" ]] && [[ -n "${CF_D1_ID:-}" ]]; then
      sed -i.bak "s/$CF_KV_ID/PLACEHOLDER_KV_ID/g" "$WRANGLER_CONFIG" 2>/dev/null || true
      sed -i.bak "s/$CF_D1_ID/PLACEHOLDER_D1_ID/g" "$WRANGLER_CONFIG" 2>/dev/null || true
      rm -f "$WRANGLER_CONFIG.bak"
    fi
  fi
}

# Always restore placeholders when script exits (keeps git clean)
trap restore_placeholders EXIT

# ── Step 0: Setup resources ──
setup_resources
echo ""

# ── Step 1: Type check ──
echo "→ Running type check..."
npm run type-check
echo "  ✓ Types OK"

# ── Step 2: Run tests ──
echo "→ Running tests..."
npm test
echo "  ✓ Tests OK"

# ── Step 3: Set secrets ──
echo ""
setup_secret() {
  local name="$1"
  # Check if secret already exists
  if wrangler secret list 2>/dev/null | grep -q "$name"; then
    echo "  $name is already set."
    read -r -p "  Update it? [y/N] " answer
    if [[ "${answer,,}" == "y" ]]; then
      wrangler secret put "$name"
    else
      echo "  Skipped."
    fi
  else
    echo "  $name is not set — adding it now..."
    wrangler secret put "$name"
  fi
}

echo "→ Checking secrets..."
setup_secret TELNYX_API_KEY
setup_secret TELNYX_PUBLIC_KEY

# ── Step 4: Apply D1 migrations ──
echo ""
echo "→ Applying D1 migrations..."
wrangler d1 migrations apply sms-mcp-gateway-db --remote
echo "  ✓ Migrations applied"

# ── Step 5: Deploy worker ──
echo ""
echo "→ Deploying worker..."
DEPLOY_OUTPUT=$(wrangler deploy 2>&1)
echo "$DEPLOY_OUTPUT"
echo "  ✓ Deployed"

# Extract worker URL from deploy output
WORKER_URL=$(echo "$DEPLOY_OUTPUT" | grep -oE 'https://[a-zA-Z0-9._-]+\.workers\.dev' | head -1)
if [[ -z "$WORKER_URL" ]]; then
  WORKER_URL="https://sms-mcp-gateway.<account>.workers.dev"
fi

# ── Step 6: Post-deploy info ──
echo ""
echo "=== Deploy complete ==="
echo ""
echo "Worker URL: $WORKER_URL"
echo ""
echo "Manual steps remaining:"
echo "  1. Seed KV with client configs: npx tsx scripts/seed-kv.ts"
echo "  2. Update Telnyx webhook URL in the Telnyx portal to:"
echo "     $WORKER_URL/webhook/telnyx"
echo "  3. Test MCP connection from Claude Desktop:"
echo '     Add to claude_desktop_config.json:'
echo '     {'
echo '       "mcpServers": {'
echo '         "sms-gateway": {'
echo "           \"url\": \"$WORKER_URL/mcp?secret=<SECRET>\""
echo '         }'
echo '       }'
echo '     }'
echo "  4. Verify health check:"
echo "     curl $WORKER_URL/"
echo "  5. Monitor logs: npm run tail"
