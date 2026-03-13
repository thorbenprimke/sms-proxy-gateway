---
title: "Project Scaffold + Infrastructure"
type: feat
status: active
date: 2026-03-13
origin: docs/pre-plans/sms-proxy-gateway-pre-plan.md
---

# Project Scaffold + Infrastructure (Phase 1)

## Overview

Initialize the Cloudflare Worker project for the SMS/MMS gateway, provision D1 and KV infrastructure, establish project structure with TypeScript types, and validate that the local development environment works end-to-end.

This plan is based on the pre-plan's Phase 1 (see `docs/pre-plans/sms-proxy-gateway-pre-plan.md`, lines 514–750) with corrections from research into current Cloudflare Workers best practices.

## Pre-Plan Critique & Key Changes

The pre-plan's Phase 1 is well-structured but has several issues that need correction:

### High-Severity Changes

| Pre-Plan Choice | Correction | Why |
|---|---|---|
| `@modelcontextprotocol/sdk` installed in Phase 1 | **Defer to Phase 3.** When needed, install both `agents` + `@modelcontextprotocol/sdk` | Cloudflare's `agents` package provides `createMcpHandler` — the native way to run MCP on Workers. Not needed until Phase 3, so don't install now. |
| Hand-written `Env` interface in `src/types/index.ts` | **Use `wrangler types`** to auto-generate `worker-configuration.d.ts` | Cloudflare now recommends generated types over manual ones. Catches config/code mismatches at compile time. |
| `@cloudflare/workers-types` in tsconfig | **Use generated `worker-configuration.d.ts` instead** | `@cloudflare/workers-types` is now only recommended for shared libraries, not application code. |
| Manual `schema.sql` executed via `wrangler d1 execute --file` | **Use D1's built-in migration system** (`wrangler d1 migrations create/apply`) | D1 tracks applied migrations in a `d1_migrations` table automatically. Prevents double-run failures. |

### Medium-Severity Changes

| Pre-Plan Choice | Correction | Why |
|---|---|---|
| `wrangler.toml` | **Use `wrangler.jsonc`** | Cloudflare recommends JSONC for new projects. Some newer features are JSONC-only. Schema validation via `$schema` field. |
| `npm init -y` | **Use `npm create cloudflare@latest`** or manual init with current best practices | C3 CLI handles scaffolding, types, and config correctly. If manual, need to be more careful. |
| JSX config in tsconfig (`jsx: "react-jsx"`, `jsxImportSource: "hono/jsx"`) | **Remove** | This is a REST API + MCP server. No JSX anywhere. Adds confusion. |
| `@types/node` as dev dependency | **Keep, but only for scripts/** | Can conflict with Workers types in `src/`. The `nodejs_compat` flag + generated types handles this. |

### Missing From Pre-Plan (Gaps)

| Gap | Impact | Resolution |
|---|---|---|
| No `.gitignore` | `node_modules/`, `.wrangler/`, `.dev.vars` would be committed | Add `.gitignore` as first step |
| No `.dev.vars` / `.dev.vars.example` | `wrangler dev` will have `undefined` secrets, misleading "starts without errors" validation | Create `.dev.vars.example` documenting required secrets |
| No `git init` | No version control baseline before Phase 2 | Initialize git + first commit at end of Phase 1 |
| No test framework | Retrofitting tests is harder than scaffolding from start | Add `vitest` + `@cloudflare/vitest-pool-workers` now |
| Empty stubs contradict validation | An empty `index.ts` won't pass `npm run dev` — wrangler needs a fetch handler | `index.ts` must be a minimal working Hono app |
| No migration idempotency | Running `db:migrate` twice fails with "table already exists" | D1 migration system handles this automatically |
| `scripts/setup-d1.ts` listed but never defined | Phantom file in project structure | Remove — `npm run db:migrate` already handles D1 setup |
| Secret hashing strategy undefined | Inconsistency between `ClientConfig.secret` (plaintext) and KV key `secret:<hashed_secret>` | Decide now: hash with SHA-256 for lookup key, store plaintext in `ClientConfig` value |
| No error response pattern | Phase 2 will need consistent error formatting across all routes | Define shared error types/utilities in scaffold |
| Project naming mismatch | Pre-plan says `mkdir sms-mcp-gateway` but repo dir is `sms-proxy-gateway` | Use existing directory. Wrangler `name` controls deployed worker name independently. |

## Proposed Solution

Set up the project in the existing `sms-proxy-gateway` directory using current Cloudflare Workers best practices: `wrangler.jsonc` for config, D1 migrations system, generated types, and `vitest` for testing. Create a minimal working Hono app that passes all validation checks.

## Technical Approach

### Phase 1.1: Project Initialization

1. **Initialize npm project**

```bash
npm init -y
```

Update `package.json` with correct name (`sms-proxy-gateway`), description, and `"type": "module"`.

2. **Install dependencies**

```bash
# Runtime
npm install hono

# Dev
npm install -D wrangler typescript vitest @cloudflare/vitest-pool-workers
```

Note: `@modelcontextprotocol/sdk` and `agents` are **deferred to Phase 3**. `@cloudflare/workers-types` is replaced by `wrangler types`.

3. **Create `.gitignore`**

```gitignore
node_modules/
dist/
.wrangler/
.dev.vars
*.local
```

4. **Create `.dev.vars.example`**

```
# Copy to .dev.vars and fill in real values for local development
TELNYX_API_KEY=your_telnyx_api_key_here
TELNYX_PUBLIC_KEY=your_telnyx_ed25519_public_key_here
```

### Phase 1.2: Wrangler + TypeScript Configuration

5. **Create `wrangler.jsonc`**

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "sms-mcp-gateway",
  "main": "src/index.ts",
  "compatibility_date": "2026-03-13",
  "compatibility_flags": ["nodejs_compat"],

  "kv_namespaces": [
    {
      "binding": "CONFIG",
      "id": "PLACEHOLDER_KV_ID"
    }
  ],

  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "sms-mcp-gateway-db",
      "database_id": "PLACEHOLDER_D1_ID",
      "migrations_dir": "migrations"
    }
  ]
}
```

6. **Provision infrastructure and update IDs**

```bash
wrangler kv namespace create CONFIG
wrangler d1 create sms-mcp-gateway-db
```

Update `wrangler.jsonc` with the real IDs from the output.

7. **Generate types**

```bash
npx wrangler types
```

This creates `worker-configuration.d.ts` with the `Env` interface matching wrangler bindings.

8. **Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "types": ["./worker-configuration.d.ts"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "isolatedModules": true,
    "resolveJsonModule": true
  },
  "include": ["src/**/*.ts"],
  "exclude": ["node_modules", "dist"]
}
```

No JSX config — this is a pure API project.

9. **Create `vitest.config.ts`**

```typescript
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.jsonc" },
      },
    },
  },
});
```

### Phase 1.3: D1 Schema Migration

10. **Create initial migration**

```bash
wrangler d1 migrations create sms-mcp-gateway-db initial-schema
```

This creates `migrations/0001_initial-schema.sql`. Populate it with:

```sql
-- Messages audit log
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  telnyx_message_id TEXT,
  telnyx_group_message_id TEXT,
  client_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  message_type TEXT NOT NULL CHECK (message_type IN ('sms', 'mms', 'group_mms')),
  from_number TEXT NOT NULL,
  to_numbers TEXT NOT NULL,
  body TEXT,
  media_urls TEXT,
  status TEXT,
  telnyx_cost TEXT,
  webhook_forwarded_at TEXT,
  webhook_forward_status INTEGER,
  raw_payload TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_messages_client_id ON messages(client_id);
CREATE INDEX idx_messages_direction ON messages(direction);
CREATE INDEX idx_messages_created_at ON messages(created_at);
CREATE INDEX idx_messages_telnyx_message_id ON messages(telnyx_message_id);
CREATE INDEX idx_messages_from_number ON messages(from_number);

-- Webhook events log
CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  telnyx_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  client_id TEXT,
  phone_number TEXT,
  signature_valid INTEGER NOT NULL,
  forwarded INTEGER NOT NULL DEFAULT 0,
  forward_status INTEGER,
  raw_payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_webhook_events_event_type ON webhook_events(event_type);
CREATE INDEX idx_webhook_events_client_id ON webhook_events(client_id);
CREATE INDEX idx_webhook_events_created_at ON webhook_events(created_at);
```

Note: Added `CHECK` constraints on `direction` and `message_type` for data integrity — not in the pre-plan.

11. **Apply migration locally**

```bash
wrangler d1 migrations apply sms-mcp-gateway-db --local
```

### Phase 1.4: Project Structure & Source Files

12. **Create directory structure and source files**

```
sms-proxy-gateway/
├── wrangler.jsonc                    # Cloudflare config (was .toml in pre-plan)
├── worker-configuration.d.ts         # Auto-generated by wrangler types
├── package.json
├── tsconfig.json
├── vitest.config.ts                  # Test config (NEW)
├── .gitignore                        # (NEW)
├── .dev.vars.example                 # (NEW)
├── migrations/
│   └── 0001_initial-schema.sql       # D1 migration (replaces src/db/schema.sql)
├── src/
│   ├── index.ts                      # Entry point: minimal Hono app
│   ├── routes/
│   │   ├── api.ts                    # REST API route stubs
│   │   └── webhook.ts                # Webhook route stubs
│   ├── mcp/
│   │   └── tools.ts                  # MCP tool stubs (empty until Phase 3)
│   ├── services/
│   │   ├── telnyx.ts                 # Telnyx API client stubs
│   │   ├── auth.ts                   # Auth middleware stubs
│   │   ├── webhook-verify.ts         # Signature verification stubs
│   │   └── webhook-forward.ts        # Webhook forwarding stubs
│   ├── db/
│   │   └── queries.ts                # D1 query helper stubs
│   ├── config/
│   │   └── kv.ts                     # KV helper stubs
│   └── types/
│       └── index.ts                  # App-specific types (Telnyx payloads, API types)
├── scripts/
│   └── seed-kv.ts                    # KV seeding script (renamed from setup-kv.ts)
├── tests/
│   └── index.test.ts                 # Smoke test (NEW)
└── README.md
```

Changes from pre-plan:
- `schema.sql` moves to `migrations/0001_initial-schema.sql`
- `scripts/setup-d1.ts` removed (D1 migrations handle this)
- `scripts/setup-kv.ts` renamed to `scripts/seed-kv.ts` (clearer intent)
- `tests/` directory added
- `.gitignore` and `.dev.vars.example` added
- `vitest.config.ts` added
- `worker-configuration.d.ts` generated (replaces manual Env type)

13. **`src/index.ts` — Minimal working Hono app**

Must be a working app, not an empty stub, so `npm run dev` validation passes:

```typescript
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';

const app = new Hono<{ Bindings: Env }>();

app.use('*', cors());
app.use('*', logger());

app.get('/', (c) => c.json({
  service: 'sms-mcp-gateway',
  status: 'ok',
  version: '0.1.0'
}));

// Routes will be mounted in Phase 2:
// app.route('/api', api);
// app.route('/webhook', webhook);

export default app;
```

14. **`src/types/index.ts` — Application-specific types**

The `Env` interface is auto-generated by `wrangler types`. This file defines Telnyx payload types and API request/response types only:

```typescript
// Telnyx webhook payload types
export interface TelnyxWebhookEvent {
  data: {
    event_type: string;
    id: string;
    occurred_at: string;
    payload: TelnyxMessagePayload;
    record_type: string;
  };
  meta: {
    attempt: number;
    delivered_to: string;
  };
}

export interface TelnyxMessagePayload {
  direction: 'inbound' | 'outbound';
  encoding: string;
  from: {
    carrier: string;
    line_type: string;
    phone_number: string;
    status: string;
  };
  id: string;
  media: TelnyxMedia[];
  messaging_profile_id: string;
  text: string;
  to: {
    carrier: string;
    line_type: string;
    phone_number: string;
    status: string;
  }[];
  cc?: string[];
  type: 'SMS' | 'MMS';
  group_message_id?: string;
}

export interface TelnyxMedia {
  content_type: string;
  url: string;
  sha256?: string;
  size?: number;
}

// KV config types
export interface ClientConfig {
  client_id: string;
  name: string;
  secret: string;
  phone_number: string;
  telnyx_messaging_profile_id: string;
  webhook_callback_url: string;
  active: boolean;
  created_at: string;
}

// API request types
export interface SendSmsRequest {
  to: string;
  body: string;
  media_urls?: string[];
}

export interface SendGroupRequest {
  to: string[];
  body: string;
  media_urls?: string[];
  subject?: string;
}

// API response types
export interface MessageResponse {
  success: boolean;
  message_id?: string;
  group_message_id?: string;
  from: string;
  to: string | string[];
  type: 'sms' | 'mms' | 'group_mms';
  error?: string;
}
```

15. **All other `src/` stubs** — Minimal exports so TypeScript compiles:

Each file should export an empty placeholder (e.g., `// Implementation in Phase 2`) rather than truly empty, so imports resolve.

16. **`scripts/seed-kv.ts`** — KV seeding script (improved from pre-plan):

Same concept as pre-plan, but note that for local dev, commands need `--local` flag. The script should output both remote and local variants.

17. **`tests/index.test.ts`** — Smoke test:

```typescript
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import app from "../src/index";

describe("Health check", () => {
  it("responds with status ok", async () => {
    const res = await app.fetch(new Request("http://localhost/"), env, createExecutionContext());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });
});
```

### Phase 1.5: npm Scripts

18. **Update `package.json` scripts**

```json
{
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "generate-types": "wrangler types",
    "type-check": "npm run generate-types && tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest",
    "db:migrate:local": "wrangler d1 migrations apply sms-mcp-gateway-db --local",
    "db:migrate:remote": "wrangler d1 migrations apply sms-mcp-gateway-db --remote",
    "tail": "wrangler tail"
  }
}
```

Changes from pre-plan:
- `db:migrate` split into `db:migrate:local` and `db:migrate:remote` (explicit is better)
- Added `generate-types` and `type-check`
- Added `test` and `test:watch`
- Removed raw `wrangler d1 execute --file` approach

### Phase 1.6: Git Initialization & First Commit

19. **Initialize git and create first commit**

```bash
git init
git add .
git commit -m "Phase 1: Project scaffold and infrastructure"
```

## Design Decision: Secret Hashing

The pre-plan has an inconsistency. The `ClientConfig` type stores `secret` as plaintext, while the KV lookup key is `secret:<hashed_secret>`. The seeding script stores plaintext. The resolution:

- **KV lookup key**: `secret:<sha256_hex_of_secret>` — hash the secret for the lookup index
- **KV `client:<id>` value**: Store the secret as plaintext in the `ClientConfig` JSON value (KV values are not publicly accessible; the secret is needed for comparison if we add rotation later)
- **Auth flow** (Phase 2): Hash the incoming `Authorization: Bearer <secret>` → look up `secret:<hash>` → get `client_id` → fetch `client:<client_id>`

The seeding script should perform SHA-256 hashing when writing the lookup key. This decision is documented here so Phase 2's `auth.ts` implementation is consistent.

## Acceptance Criteria

- [x] `npm run dev` starts the Worker locally without errors
- [x] `curl http://localhost:8787/` returns `{ "service": "sms-mcp-gateway", "status": "ok", "version": "0.1.0" }`
- [x] `npm run type-check` passes with zero errors
- [x] `npm run test` passes the health check smoke test
- [x] D1 tables exist locally (`wrangler d1 execute sms-mcp-gateway-db --local --command "SELECT name FROM sqlite_master WHERE type='table'"` shows `messages` and `webhook_events`)
- [ ] KV namespace exists (`wrangler kv namespace list` includes `CONFIG`) — placeholder ID only, real provisioning deferred to deploy time
- [x] All source files in `src/` exist and compile
- [x] `.gitignore` prevents `node_modules/`, `.wrangler/`, `.dev.vars` from being tracked
- [ ] Git repo initialized with clean first commit — ready for commit

## Dependencies & Risks

**Dependencies:**
- Phase 0 must be complete (Cloudflare + Telnyx accounts created, wrangler authenticated)
- `wrangler login` must have been run

**Risks:**
- `wrangler types` output format may differ from expected — verify the generated `Env` interface includes `CONFIG: KVNamespace` and `DB: D1Database` bindings
- `@cloudflare/vitest-pool-workers` compatibility with `wrangler.jsonc` — if issues, fall back to `wrangler.toml`
- D1 migration system requires wrangler 3.x+ — verify installed version

## Sources & References

### Origin

- **Pre-plan document:** [docs/pre-plans/sms-proxy-gateway-pre-plan.md](../pre-plans/sms-proxy-gateway-pre-plan.md) — Phase 1 (lines 514–750). Key changes: `wrangler.jsonc` over `.toml`, D1 migrations over manual schema, generated types over hand-written, deferred MCP SDK to Phase 3.

### Key Research Findings

- Cloudflare now recommends `wrangler.jsonc` with `$schema` for new projects
- `wrangler types` generates `worker-configuration.d.ts` — replaces manual `Env` interface and `@cloudflare/workers-types`
- D1 has built-in migration tracking (`wrangler d1 migrations create/apply`)
- MCP on Workers uses `agents` package + `@modelcontextprotocol/sdk` with `createMcpHandler` — **must create new McpServer instance per request** (SDK 1.26.0+ security requirement)
- `nodejs_compat` flag automatically enables `nodejs_compat_v2` with compatibility dates >= 2024-09-23
