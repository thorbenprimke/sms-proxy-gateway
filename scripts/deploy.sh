#!/usr/bin/env bash
set -euo pipefail

echo "=== SMS MCP Gateway Deploy ==="
echo ""

# 1. Type check
echo "→ Running type check..."
npm run type-check
echo "  ✓ Types OK"

# 2. Run tests
echo "→ Running tests..."
npm test
echo "  ✓ Tests OK"

# 3. Set secrets (interactive — prompts for values)
echo ""
echo "→ Setting secrets (you'll be prompted for values)..."
echo "  If secrets are already set, press Ctrl+C and re-run with --skip-secrets"
if [[ "${1:-}" != "--skip-secrets" ]]; then
  echo "  Setting TELNYX_API_KEY..."
  wrangler secret put TELNYX_API_KEY
  echo "  Setting TELNYX_PUBLIC_KEY..."
  wrangler secret put TELNYX_PUBLIC_KEY
else
  echo "  Skipping secrets (--skip-secrets flag)"
fi

# 4. Apply D1 migrations
echo ""
echo "→ Applying D1 migrations..."
wrangler d1 migrations apply sms-mcp-gateway-db --remote
echo "  ✓ Migrations applied"

# 5. Deploy worker
echo ""
echo "→ Deploying worker..."
wrangler deploy
echo "  ✓ Deployed"

# 6. Verify deployment
echo ""
echo "→ Verifying deployment..."
WORKER_URL=$(wrangler deployments list --json 2>/dev/null | node -e "
  let data = '';
  process.stdin.on('data', d => data += d);
  process.stdin.on('end', () => {
    try {
      const deployments = JSON.parse(data);
      // Extract URL from deployment info if available
      console.log('');
    } catch { console.log(''); }
  });
" 2>/dev/null || echo "")

echo ""
echo "=== Deploy complete ==="
echo ""
echo "Manual steps remaining:"
echo "  1. Seed KV with client configs: npx tsx scripts/seed-kv.ts"
echo "  2. Update Telnyx webhook URL in the Telnyx portal to:"
echo "     https://<your-worker>.workers.dev/webhook/telnyx"
echo "  3. Test MCP connection from Claude Desktop:"
echo '     Add to claude_desktop_config.json:'
echo '     {'
echo '       "mcpServers": {'
echo '         "sms-gateway": {'
echo '           "url": "https://<your-worker>.workers.dev/mcp?secret=<GATEWAY_SECRET>"'
echo '         }'
echo '       }'
echo '     }'
echo "  4. Verify health check: curl https://<your-worker>.workers.dev/"
echo "  5. Monitor logs: npm run tail"
