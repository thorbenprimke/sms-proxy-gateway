---
title: "MCP Server + Deploy"
type: feat
status: completed
date: 2026-03-13
origin: docs/pre-plans/sms-proxy-gateway-pre-plan.md
---

# MCP Server + Deploy (Phase 3)

## Overview

Add an MCP (Model Context Protocol) server endpoint to the SMS gateway, exposing the existing service layer as MCP tools for AI assistants (Claude Desktop, etc.). Then prepare deployment scripts for Cloudflare Workers with secret setup, KV seeding, and D1 migration. This builds on Phase 1 (scaffold) and Phase 2 (core gateway logic).

## Pre-Plan Critique & Key Changes

The pre-plan's Phase 3 (lines 1103–1416 of `docs/pre-plans/sms-proxy-gateway-pre-plan.md`) is mostly sound but has several issues:

### SDK Changes

| Pre-Plan Issue | Fix | Why |
|---|---|---|
| References `@cloudflare/agents` package | **Use `agents` package** (v0.7.6+) | `@cloudflare/agents` is deprecated and renamed to `agents-sdk`, but the canonical npm package is `agents` |
| Suggests manual MCP fallback as Option B | **Not needed** — `createMcpHandler()` from `agents/mcp` is stable | The `agents` package provides a well-documented stateless handler. Manual JSON-RPC implementation adds complexity for no benefit |
| No mention of per-request McpServer instantiation | **Create new `McpServer` per request** | SDK v1.26.0+ prevents reusing a connected server instance to avoid cross-client response leaks |

### Tool Design Changes

| Pre-Plan Issue | Fix | Why |
|---|---|---|
| Separate `send_sms` and `send_group_message` MCP tools | **Unified `send_message` tool** | Matches the unified `POST /api/send` REST endpoint from Phase 2. One tool that auto-detects SMS/MMS/group MMS by recipient count |
| Tool auth via query param `?secret=` | **Support both query param and header** but prefer header `Authorization: Bearer <secret>` | Query params are logged in access logs and URL bars. Bearer header is the standard auth pattern. Query param kept for MCP clients with limited header support |

### Deploy Changes

| Pre-Plan Issue | Fix | Why |
|---|---|---|
| Manual KV seeding with raw `wrangler kv` commands | **Use existing `scripts/seed-kv.ts` script** enhanced for production | We already have a seed script from Phase 1 — extend it rather than duplicating |
| Pre-plan references `sms-gateway` name | **Use `sms-mcp-gateway`** | Project was renamed in Phase 1 |
| Health check expects `version: "1.0.0"` | **Stays `version: "0.1.0"`** | We're not at 1.0 yet |
| Pre-plan test commands reference `/api/send-group` | **Use `/api/send` with array** | Endpoint was unified in Phase 2 |

## Technical Approach

### Dependencies

Install:
```bash
npm install agents @modelcontextprotocol/sdk zod
```

- `agents` — Cloudflare's SDK providing `createMcpHandler()` and `WorkerTransport`
- `@modelcontextprotocol/sdk` — Official MCP SDK providing `McpServer`
- `zod` — Schema validation for MCP tool inputs (required by `McpServer.tool()`)

### Implementation Order

```
1. src/mcp/tools.ts       ← MCP server factory with tool definitions
2. src/mcp/auth.ts         ← MCP auth helper (extract secret, resolve client)
3. src/index.ts            ← Mount MCP handler at /mcp
4. tests/mcp.test.ts       ← MCP endpoint tests
5. scripts/deploy.sh       ← Deployment script (secrets, migrate, deploy, seed)
```

### Component Details

#### 1. MCP Server Factory — `src/mcp/tools.ts`

Create a factory function that returns a configured `McpServer` instance (new instance per request, per SDK requirement):

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export function createMcpServer(env: Env, clientConfig: ClientConfig): McpServer {
  const server = new McpServer({
    name: "sms-mcp-gateway",
    version: "0.1.0",
  });

  // Register tools...
  return server;
}
```

**Tools to register:**

**`send_message`** — Unified send (mirrors POST /api/send)
- Input schema (Zod):
  ```typescript
  {
    to: z.union([z.string(), z.array(z.string())]),  // E.164 number(s)
    body: z.string().optional(),                       // required unless media_urls
    media_urls: z.array(z.string()).optional(),
    subject: z.string().optional(),                    // only for group MMS
  }
  ```
- Validates E.164 format, recipient count (1-8), body or media_urls required
- Calls `sendMessage()` from `src/services/telnyx.ts`
- Logs to D1 via `logOutboundMessage()` + `updateOutboundMessageId()` (same log-before-send pattern as REST API)
- Returns: `{ message_id, from, to, type, status: "queued" }`

**`check_delivery_status`** — Message status lookup
- Input: `{ message_id: z.string() }`
- Calls `getMessageByTelnyxId()` scoped to client, falls back to `getMessageStatus()` from Telnyx
- Returns: `{ message_id, status, updated_at }`

**`list_recent_messages`** — Message history
- Input:
  ```typescript
  {
    limit: z.number().min(1).max(100).optional().default(20),
    direction: z.enum(["inbound", "outbound", "all"]).optional().default("all"),
    offset: z.number().min(0).optional().default(0),
  }
  ```
- Calls `listMessages()` from `src/db/queries.ts`
- Returns: array of message records

All tools reuse the **same service layer functions** as the REST API — no logic duplication.

#### 2. MCP Auth Helper — `src/mcp/auth.ts`

Extract authentication from the incoming request before MCP tools execute:

```typescript
export async function getMcpClient(
  request: Request,
  kv: KVNamespace
): Promise<ClientConfig | null>
```

Auth extraction order:
1. `Authorization: Bearer <secret>` header (preferred)
2. `?secret=<secret>` query parameter (fallback for clients with limited header support)

Uses `getClientBySecret()` from `src/config/kv.ts` — same auth flow as REST API.

#### 3. Mount MCP Handler — `src/index.ts`

```typescript
import { createMcpHandler } from "agents/mcp";
import { createMcpServer } from "./mcp/tools.js";
import { getMcpClient } from "./mcp/auth.js";

// MCP endpoint — Streamable HTTP transport
app.all("/mcp", async (c) => {
  const client = await getMcpClient(c.req.raw, c.env.CONFIG);
  if (!client) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const server = createMcpServer(c.env, client);
  const handler = createMcpHandler(server);
  return handler(c.req.raw, c.env, c.executionCtx);
});
```

Key details:
- `app.all("/mcp")` — handles both GET and POST (Streamable HTTP protocol)
- Auth happens BEFORE creating the MCP server — rejected connections never reach tool code
- New `McpServer` instance per request (SDK requirement)
- No CORS on `/mcp` — server-to-server like webhooks

#### 4. Tests — `tests/mcp.test.ts`

Integration tests using `@cloudflare/vitest-pool-workers`:

- **MCP auth**: `/mcp` without auth returns 401
- **MCP auth**: `/mcp?secret=<valid>` authenticates successfully
- **MCP auth**: `/mcp` with `Authorization: Bearer <valid>` authenticates successfully
- **Tool listing**: Authenticated request returns tool definitions (send_message, check_delivery_status, list_recent_messages)
- **Input validation**: send_message with invalid E.164 returns error
- **Input validation**: send_message with >8 recipients returns error

Note: Full end-to-end MCP tool execution requires mocking Telnyx, which is complex in the vitest-pool-workers environment. Focus tests on auth and validation; E2E testing done manually post-deploy.

#### 5. Deploy Script — `scripts/deploy.sh`

Bash script that automates the deployment checklist:

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. Type check
npm run type-check

# 2. Run tests
npm test

# 3. Set secrets (interactive — prompts for values)
echo "Setting Telnyx secrets..."
wrangler secret put TELNYX_API_KEY
wrangler secret put TELNYX_PUBLIC_KEY

# 4. Apply D1 migrations
wrangler d1 migrations apply sms-mcp-gateway-db --remote

# 5. Deploy worker
wrangler deploy

# 6. Verify deployment
WORKER_URL=$(wrangler deployments list --json | jq -r '.[0].url // empty')
echo "Deployed to: $WORKER_URL"
curl -s "$WORKER_URL/" | jq .

# 7. Remind about manual steps
echo ""
echo "=== Manual steps remaining ==="
echo "1. Seed KV with client configs: npx tsx scripts/seed-kv.ts"
echo "2. Update Telnyx webhook URL to: $WORKER_URL/webhook/telnyx"
echo "3. Test MCP connection from Claude Desktop"
```

Also update `scripts/seed-kv.ts` to support `--remote` flag for production seeding.

## System-Wide Impact

### Interaction Graph

```
POST/GET /mcp (Streamable HTTP)
  → getMcpClient → KV.get (2 lookups) → ClientConfig
  → createMcpServer(env, client)
  → createMcpHandler(server) → handles MCP protocol
  → tool call "send_message":
    → D1 INSERT (pending) → Telnyx API POST → D1 UPDATE (queued/failed)
    → return MCP result
  → tool call "check_delivery_status":
    → D1 SELECT → (optional Telnyx API GET)
    → return MCP result
  → tool call "list_recent_messages":
    → D1 SELECT (paginated, client-scoped)
    → return MCP result
```

### Error & Failure Propagation

| Layer | Error Type | Handling |
|---|---|---|
| MCP auth | Invalid/missing secret | Return 401 before MCP server is created |
| MCP tool input validation | Zod validation failure | MCP SDK returns structured error to client |
| Telnyx API (within tool) | `TelnyxApiError` | Catch and return as MCP tool error content |
| D1 write (within tool) | D1 failure | Log-before-send pattern: pending row exists. Catch update failure, return Telnyx success anyway |

### API Surface Parity

| Functionality | REST API | MCP |
|---|---|---|
| Send SMS/MMS/Group | POST /api/send | `send_message` tool |
| Check Status | GET /api/status/:id | `check_delivery_status` tool |
| List Messages | GET /api/messages | `list_recent_messages` tool |
| Auth | Bearer token header | Bearer header or `?secret=` query param |

Both interfaces use the **same service layer** — `telnyx.ts`, `queries.ts`, `kv.ts`. No logic duplication.

## Acceptance Criteria

### Functional Requirements

- [x] `POST /mcp` without auth returns 401
- [x] `POST /mcp?secret=<valid>` authenticates and returns MCP response
- [x] `POST /mcp` with `Authorization: Bearer <valid>` authenticates
- [x] MCP `tools/list` returns 3 tools: send_message, check_delivery_status, list_recent_messages
- [x] `send_message` with single `to` sends SMS via Telnyx, returns message_id
- [x] `send_message` with `to` array of 2-8 sends group MMS
- [x] `send_message` with >8 recipients returns validation error
- [x] `send_message` with invalid E.164 returns validation error
- [x] `send_message` logs to D1 (same log-before-send pattern as REST API)
- [x] `check_delivery_status` returns status scoped to authenticated client
- [x] `list_recent_messages` returns paginated results scoped to authenticated client
- [x] Health check at `/` still works
- [x] All existing REST API tests still pass

### Deployment Requirements

- [x] `scripts/deploy.sh` runs type-check, tests, sets secrets, migrates D1, deploys
- [ ] Worker is accessible at `https://sms-mcp-gateway.<account>.workers.dev`
- [ ] Secrets are set (TELNYX_API_KEY, TELNYX_PUBLIC_KEY)
- [ ] D1 migrations applied remotely
- [ ] KV seeded with at least one client config

### Non-Functional Requirements

- [x] MCP server creates new `McpServer` instance per request (no cross-client leaks)
- [x] All MCP tools reuse existing service layer (no logic duplication)
- [x] Zod schemas validate all tool inputs
- [x] TypeScript compiles with zero errors
- [x] `npm run test` passes (existing + new tests)

## Dependencies & Risks

**Dependencies:**
- Phase 2 must be complete (done)
- `agents` package must be compatible with current wrangler/Workers runtime
- `@modelcontextprotocol/sdk` McpServer API must match documented patterns
- `nodejs_compat` already enabled in wrangler.jsonc

**Risks:**
- `createMcpHandler()` API may differ from docs — need to verify against actual package exports during implementation
- MCP SDK `McpServer.tool()` Zod schema format may have changed — test with simple tool first
- Streamable HTTP transport may require specific response headers that Hono's `app.all()` doesn't set automatically — may need to pass raw request/response
- Deploy script assumes `wrangler` is authenticated — user must run `wrangler login` first

## Sources & References

### Origin

- **Pre-plan document:** [docs/pre-plans/sms-proxy-gateway-pre-plan.md](../pre-plans/sms-proxy-gateway-pre-plan.md) — Phase 3 (lines 1103–1416). Key changes: unified send_message tool (not separate), `agents` package (not `@cloudflare/agents`), per-request McpServer instantiation.

### Previous Plans

- [Phase 1: Project Scaffold](2026-03-13-feat-project-scaffold-infrastructure-plan.md) — established project structure, test framework, KV/D1 bindings
- [Phase 2: Core Gateway Logic](2026-03-13-feat-core-gateway-logic-plan.md) — implemented service layer that MCP tools will reuse. Key decision: unified `/api/send` → unified `send_message` MCP tool.

### Research Findings

- **`agents` npm package** (v0.7.6): Cloudflare's SDK for building agents and MCP servers on Workers. Exports `createMcpHandler` from `agents/mcp` for stateless servers.
- **`@cloudflare/agents`** is deprecated — renamed to `agents`.
- **`createMcpHandler()`**: Takes an `McpServer` instance, returns a `(request, env, ctx) => Promise<Response>` handler. Supports Streamable HTTP transport on `/mcp` by default.
- **Per-request instantiation**: MCP SDK v1.26.0+ requires a new `McpServer` per request to prevent cross-client leaks.
- **Transport**: Streamable HTTP is the current standard (single POST endpoint). SSE is deprecated.
- [Cloudflare MCP docs](https://developers.cloudflare.com/agents/guides/remote-mcp-server/)
- [createMcpHandler API reference](https://developers.cloudflare.com/agents/model-context-protocol/mcp-handler-api/)
- [agents on npm](https://www.npmjs.com/package/agents)
