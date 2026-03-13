# SMS Gateway — Implementation Plan

## Project: Telnyx SMS/MMS Gateway on Cloudflare Workers

**Owner:** Thorben Primke
**Date:** March 12, 2026
**Status:** Planning / Pre-Implementation

---

## Executive Summary

Build a multi-tenant SMS/MMS gateway deployed as a Cloudflare Worker that proxies between authenticated clients (Roux/OpenClaw, dreamer.com, future projects) and the Telnyx Messaging API. The gateway provides both a REST API and an MCP (Model Context Protocol) server endpoint, enabling any AI agent or application to send/receive SMS, MMS, and group messages through a secure, centralized service.

---

## Architecture Overview

```
                       ┌──────────────────────────────────────────────┐
                       │         Cloudflare Worker: sms-gateway       │
                       │                                              │
┌─────────────┐        │  ┌────────────────────────────────────────┐  │        ┌──────────┐
│ Roux/OpenClaw│───────▶│  │  Hono Router                         │  │───────▶│          │
│ (secret: A)  │  REST  │  │  ┌──────────────┐ ┌───────────────┐  │  │  REST  │  Telnyx  │
├─────────────┤  or    │  │  │ Auth         │ │ Telnyx        │  │  │        │  API v2  │
│ dreamer.com  │───────▶│  │  │ Middleware   │ │ Service Layer │  │  │◀───────│          │
│ (secret: B)  │  MCP   │  │  └──────────────┘ └───────────────┘  │  │webhook │          │
├─────────────┤        │  │  ┌──────────────┐ ┌───────────────┐  │  │        └──────────┘
│ Future Client│───────▶│  │  │ REST API     │ │ MCP Server    │  │  │
│ (secret: C)  │        │  │  │ /api/*       │ │ /mcp          │  │  │
└─────────────┘        │  │  └──────────────┘ └───────────────┘  │  │
                       │  │  ┌──────────────┐ ┌───────────────┐  │  │
                       │  │  │ Webhook      │ │ Audit Logger  │  │  │
                       │  │  │ Receiver     │ │ (D1 SQLite)   │  │  │
                       │  │  │ /webhook     │ │               │  │  │
                       │  │  └──────┬───────┘ └───────────────┘  │  │
                       │  └────────┼─────────────────────────────┘  │
                       │           │           ┌───────────────┐    │
                       │           │           │ KV Config     │    │
                       │           │           │ Store         │    │
                       │           │           └───────────────┘    │
                       └───────────┼───────────────────────────────┘
                                   │
                    ┌──────────────┴──────────────┐
                    ▼                             ▼
            ┌──────────────┐              ┌──────────────┐
            │ Roux webhook │              │ dreamer.com  │
            │ callback URL │              │ callback URL │
            └──────────────┘              └──────────────┘
```

### Data Flow — Outbound (Client sends SMS/MMS)

1. Client sends request to Worker (REST `POST /api/send` or MCP tool `send_sms`)
2. Auth middleware validates the client's gateway secret against KV
3. KV lookup determines which Telnyx phone number is assigned to this client
4. Worker calls Telnyx API v2 using the account-wide Telnyx API key
5. Response (message ID, status) returned to client
6. Audit log written to D1

### Data Flow — Inbound (Someone texts the Telnyx number)

1. Telnyx POSTs webhook to `https://sms-gateway.<account>.workers.dev/webhook/telnyx`
2. Worker verifies ED25519 signature using Telnyx public key
3. Worker extracts the destination phone number (`payload.to[0].phone_number`)
4. KV lookup: find which client owns this phone number → get their callback URL
5. Worker forwards the webhook payload to the client's callback URL
6. Audit log written to D1
7. Worker returns `200 OK` to Telnyx (must be within 5 seconds)

---

## Key Design Decisions

### Why Cloudflare Workers

- **Native MCP support**: Cloudflare Agents SDK provides `createMcpHandler()` for Streamable HTTP transport — the current MCP spec standard. MCP server is just a `/mcp` route on the same Worker.
- **Edge performance**: Sub-50ms response times globally. Telnyx webhooks require 2xx within 5 seconds — Workers respond in <50ms.
- **Integrated storage**: KV for config (client secrets, phone numbers, webhook URLs), D1 for audit logging. Both native, no external dependencies.
- **One-command deploy**: `wrangler deploy` ships everything.
- **No cold starts**: Workers are always-warm, unlike Lambda/Vercel Edge.
- **Cost**: Free tier covers 100K requests/day. Paid plan ($5/mo) gives 10M requests/month.

### Why Hono

- Lightweight router designed for Cloudflare Workers and edge runtimes
- Built-in middleware support (CORS, logging, custom auth)
- TypeScript-first
- ~14KB, zero external dependencies
- Widely adopted in the Workers ecosystem

### Authentication Model

- **One Telnyx API key** for the entire account (stored as a Wrangler secret, never exposed to clients)
- **Per-client gateway secrets** stored in KV. Each client authenticates to the Worker with their unique secret.
- REST: `Authorization: Bearer <gateway_secret>` header
- MCP: Gateway secret passed as query parameter on connection URL or via custom header
- The Worker validates the secret against KV, identifies the client, and determines which phone number to use

### Group Messaging

- Telnyx supports group MMS via `POST /v2/messages/group_mms`
- Up to 8 participants per conversation
- Uses MMS protocol under the hood (even for text-only group messages)
- Inbound group messages include a `cc` field listing all participants
- We expose this as a `send_group_message` tool/endpoint that accepts an array of recipient numbers

---

## KV Config Schema

Each client is stored in KV under key `client:<client_id>`:

```json
{
  "client_id": "clawdbot",
  "name": "Roux / OpenClaw",
  "secret": "gw_sk_xxxxxxxxxxxxxxxxxxxx",
  "phone_number": "+15045551234",
  "telnyx_messaging_profile_id": "mp_xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "webhook_callback_url": "https://roux.example.com/sms/inbound",
  "active": true,
  "created_at": "2026-03-12T00:00:00Z"
}
```

Secondary index in KV for phone number → client lookup (used for inbound routing):
- Key: `phone:<+15045551234>` → Value: `"clawdbot"` (the client_id)

Secondary index for secret → client lookup (used for auth):
- Key: `secret:<hashed_secret>` → Value: `"clawdbot"` (the client_id)

---

## D1 Audit Log Schema

```sql
CREATE TABLE messages (
  id TEXT PRIMARY KEY,                    -- UUID generated by Worker
  telnyx_message_id TEXT,                 -- Telnyx's message ID
  telnyx_group_message_id TEXT,           -- For group messages
  client_id TEXT NOT NULL,                -- Which client sent/owns this
  direction TEXT NOT NULL,                -- 'outbound' or 'inbound'
  message_type TEXT NOT NULL,             -- 'sms', 'mms', 'group_mms'
  from_number TEXT NOT NULL,
  to_numbers TEXT NOT NULL,               -- JSON array of E.164 numbers
  body TEXT,                              -- Message text (nullable for MMS-only)
  media_urls TEXT,                        -- JSON array of media URLs (nullable)
  status TEXT,                            -- 'queued', 'sent', 'delivered', 'failed', etc.
  telnyx_cost TEXT,                       -- Cost from Telnyx (nullable)
  webhook_forwarded_at TEXT,              -- When we forwarded inbound to client
  webhook_forward_status INTEGER,         -- HTTP status from client's webhook
  raw_payload TEXT,                       -- Full Telnyx payload (JSON) for debugging
  error TEXT,                             -- Error message if something failed
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_messages_client_id ON messages(client_id);
CREATE INDEX idx_messages_direction ON messages(direction);
CREATE INDEX idx_messages_created_at ON messages(created_at);
CREATE INDEX idx_messages_telnyx_message_id ON messages(telnyx_message_id);
CREATE INDEX idx_messages_from_number ON messages(from_number);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  telnyx_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,               -- 'message.received', 'message.finalized', etc.
  client_id TEXT,                         -- Resolved client (nullable if unknown number)
  phone_number TEXT,                      -- The Telnyx number involved
  signature_valid INTEGER NOT NULL,       -- 1 if ED25519 sig verified, 0 if not
  forwarded INTEGER NOT NULL DEFAULT 0,   -- 1 if successfully forwarded to client webhook
  forward_status INTEGER,                 -- HTTP status from forwarding
  raw_payload TEXT NOT NULL,              -- Full webhook body
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_webhook_events_event_type ON webhook_events(event_type);
CREATE INDEX idx_webhook_events_client_id ON webhook_events(client_id);
CREATE INDEX idx_webhook_events_created_at ON webhook_events(created_at);
```

---

## REST API Endpoints

All endpoints (except `/webhook/telnyx`) require `Authorization: Bearer <gateway_secret>` header.

### Send SMS
```
POST /api/send
Content-Type: application/json
Authorization: Bearer <gateway_secret>

{
  "to": "+15551234567",
  "body": "Hello from the gateway!",
  "media_urls": ["https://example.com/image.jpg"]  // optional → upgrades to MMS
}
```
- If `media_urls` is present, sends as MMS via Telnyx `/v2/messages` with `media_urls`
- If `media_urls` is absent, sends as SMS via Telnyx `/v2/messages`
- `from` is automatically set from the client's KV config (the assigned phone number)

Response:
```json
{
  "success": true,
  "message_id": "telnyx-msg-id-xxx",
  "from": "+15045551234",
  "to": "+15551234567",
  "type": "sms"
}
```

### Send Group Message
```
POST /api/send-group
Content-Type: application/json
Authorization: Bearer <gateway_secret>

{
  "to": ["+15551234567", "+15559876543"],
  "body": "Hey team!",
  "media_urls": ["https://example.com/photo.jpg"],  // optional
  "subject": "Team update"                            // optional
}
```
- Calls Telnyx `POST /v2/messages/group_mms`
- Max 8 recipients (Telnyx limit)
- Always uses MMS protocol (Telnyx requirement for group messaging)

Response:
```json
{
  "success": true,
  "group_message_id": "telnyx-group-id-xxx",
  "from": "+15045551234",
  "to": ["+15551234567", "+15559876543"],
  "type": "group_mms"
}
```

### Check Delivery Status
```
GET /api/status/:message_id
Authorization: Bearer <gateway_secret>
```
- Queries D1 for the latest status from webhook events
- Falls back to Telnyx API if no webhook event recorded

Response:
```json
{
  "message_id": "telnyx-msg-id-xxx",
  "status": "delivered",
  "updated_at": "2026-03-12T10:30:00Z"
}
```

### List Recent Messages
```
GET /api/messages?limit=20&offset=0&direction=outbound
Authorization: Bearer <gateway_secret>
```
- Queries D1 audit log
- Filtered to only show messages belonging to the authenticated client
- Supports `direction` filter (inbound/outbound/all)
- Supports `limit` and `offset` pagination

### Telnyx Webhook Receiver (No auth — Telnyx signature verification instead)
```
POST /webhook/telnyx
```
- Verifies ED25519 signature from `telnyx-signature-ed25519` and `telnyx-timestamp` headers
- Handles `message.received` (inbound SMS/MMS/group) → forward to client webhook
- Handles `message.finalized` (delivery status) → update D1 audit log
- Returns `200 OK` immediately, processes forwarding asynchronously via `ctx.waitUntil()`

---

## MCP Server Tools

The MCP server is mounted at `/mcp` using Cloudflare's `createMcpHandler()`. Authentication is via the gateway secret passed as a query parameter: `https://sms-gateway.<account>.workers.dev/mcp?secret=<gateway_secret>` (or via a custom `X-Gateway-Secret` header if the MCP client supports it).

### Tool: `send_sms`
```
Send an SMS or MMS message to a single recipient.

Parameters:
  - to: string (required) — Recipient phone number in E.164 format (e.g., "+15551234567")
  - body: string (required) — Message text content
  - media_urls: string[] (optional) — Array of media URLs to attach (converts to MMS)

Returns: Message ID, status, and sender number
```

### Tool: `send_group_message`
```
Send a group message to multiple recipients (up to 8). Uses MMS protocol.

Parameters:
  - to: string[] (required) — Array of recipient phone numbers in E.164 format (2-8 numbers)
  - body: string (required) — Message text content
  - media_urls: string[] (optional) — Array of media URLs to attach
  - subject: string (optional) — Message subject line

Returns: Group message ID, status, and sender number
```

### Tool: `check_delivery_status`
```
Check the delivery status of a previously sent message.

Parameters:
  - message_id: string (required) — The Telnyx message ID returned from send_sms or send_group_message

Returns: Current delivery status (queued, sending, sent, delivered, delivery_failed, etc.)
```

### Tool: `list_recent_messages`
```
List recent messages sent or received through this gateway.

Parameters:
  - limit: number (optional, default 20, max 100) — Number of messages to return
  - direction: string (optional, "inbound" | "outbound" | "all", default "all") — Filter by direction
  - offset: number (optional, default 0) — Pagination offset

Returns: Array of message records with id, direction, type, from, to, body, status, timestamp
```

---

## Project Structure

```
sms-gateway/
├── wrangler.toml                  # Cloudflare Worker config (bindings, D1, KV)
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts                   # Entry point: Hono app + MCP handler
│   ├── routes/
│   │   ├── api.ts                 # REST API routes (/api/send, /api/send-group, etc.)
│   │   └── webhook.ts             # Telnyx webhook receiver (/webhook/telnyx)
│   ├── mcp/
│   │   └── tools.ts               # MCP tool definitions (send_sms, send_group, etc.)
│   ├── services/
│   │   ├── telnyx.ts              # Telnyx API client (send, group_mms, status)
│   │   ├── auth.ts                # Auth middleware (secret validation via KV)
│   │   ├── webhook-verify.ts      # ED25519 signature verification for Telnyx webhooks
│   │   └── webhook-forward.ts     # Forward inbound messages to client callback URLs
│   ├── db/
│   │   ├── schema.sql             # D1 schema (messages, webhook_events tables)
│   │   └── queries.ts             # D1 query helpers (log message, update status, list)
│   ├── config/
│   │   └── kv.ts                  # KV helpers (get client by secret, by phone, etc.)
│   └── types/
│       └── index.ts               # TypeScript types (Env bindings, Telnyx payloads, etc.)
├── scripts/
│   ├── setup-kv.ts                # Script to seed KV with initial client configs
│   └── setup-d1.ts                # Script to run D1 migrations
└── README.md                      # Setup, deploy, and integration instructions
```

---

## Wrangler Configuration

```toml
name = "sms-gateway"
main = "src/index.ts"
compatibility_date = "2026-03-01"
compatibility_flags = ["nodejs_compat"]

[vars]
ENVIRONMENT = "production"

# KV Namespace for client config
[[kv_namespaces]]
binding = "CONFIG"
id = "<will be generated>"

# D1 Database for audit logging
[[d1_databases]]
binding = "DB"
database_name = "sms-gateway-db"
database_id = "<will be generated>"

# Secrets (set via `wrangler secret put`):
# TELNYX_API_KEY          — Telnyx API v2 key
# TELNYX_PUBLIC_KEY       — Telnyx ED25519 public key for webhook verification
```

---

## Environment Bindings (TypeScript)

```typescript
interface Env {
  // KV
  CONFIG: KVNamespace;

  // D1
  DB: D1Database;

  // Secrets
  TELNYX_API_KEY: string;
  TELNYX_PUBLIC_KEY: string;

  // Vars
  ENVIRONMENT: string;
}
```

---

# PLAN 0: Telnyx + Cloudflare Account Setup (Manual)

**Objective:** Set up all external accounts, purchase a phone number, configure Telnyx messaging profile, create Cloudflare account, and collect all credentials needed for deployment.

**Estimated time:** 30–60 minutes

## Step 1: Cloudflare Account Setup

1. Go to https://dash.cloudflare.com/sign-up
2. Create account with your email
3. Verify email
4. Navigate to **Workers & Pages** in the left sidebar
5. Note your account subdomain: `<account>.workers.dev` — this is where the Worker will be deployed
6. **Add Travis as collaborator** (if needed):
   - Go to **Manage Account** → **Members**
   - Invite Travis's email with appropriate role (Admin or Developer)

## Step 2: Install Wrangler CLI

```bash
npm install -g wrangler
wrangler login
```

This opens a browser to authenticate. Confirm the permissions.

## Step 3: Telnyx Messaging Profile Setup

1. Log in to https://portal.telnyx.com
2. Navigate to **Messaging** → **Programmable Messaging**
3. Click **Add New Profile** (or **Create Messaging Profile**)
4. Name it something like "SMS Gateway — Production"
5. Under **Inbound Settings**:
   - **Webhook URL**: Leave blank for now (we'll set this after deploying the Worker)
   - **Webhook Version**: Select **v2**
   - **Failover URL**: Leave blank for now
6. Save the profile
7. Note the **Messaging Profile ID** (you'll need this for KV config)

## Step 4: Purchase a Phone Number

1. In Telnyx portal, go to **Numbers** → **Search & Buy**
2. Search for a US number (e.g., area code 504 for New Orleans, or any preferred area code)
3. Ensure the number has **SMS** and **MMS** capabilities (check the icons/checkmarks)
4. Purchase the number
5. Assign it to the messaging profile you created in Step 3:
   - Go to **Numbers** → **My Numbers**
   - Find the number, click edit/configure
   - Set **Messaging Profile** to the one you created
6. Note the phone number in E.164 format (e.g., `+15045551234`)

## Step 5: 10DLC Registration (Required for US A2P Messaging)

> **Important**: As of February 2024, all US long-code SMS/MMS traffic must be registered with 10DLC (10-Digit Long Code) via The Campaign Registry (TCR). Without this, carriers will block or throttle your messages.

1. In Telnyx portal, go to **Messaging** → **10DLC**
2. **Register your Brand**:
   - Business name, EIN/Tax ID, address, website
   - Entity type (likely "Small Business" or "Sole Proprietor" — use what's appropriate for Duel Studios Inc.)
   - Vertical (Technology)
3. **Create a Campaign**:
   - Use case: Select what best fits (e.g., "Mixed" or "Customer Care" or "2FA" — depends on your actual use)
   - Sample messages: Provide 2-3 example messages that represent what you'll send
   - Opt-in flow description: Describe how users consent to receive messages
   - Link the campaign to your messaging profile
4. **Assign your phone number(s)** to the campaign
5. Wait for approval (usually 1-5 business days, sometimes faster)

> **Note**: You can still test messaging during 10DLC review in most cases, but throughput will be limited. Once approved, you get higher throughput rates.

## Step 6: Collect Credentials

After all setup, you should have:

| Credential | Where to find it | Will be stored as |
|---|---|---|
| Telnyx API Key (v2) | Portal → Auth → API Keys | Wrangler secret: `TELNYX_API_KEY` |
| Telnyx Public Key (ED25519) | Portal → Account Settings → Keys & Credentials → Public Key | Wrangler secret: `TELNYX_PUBLIC_KEY` |
| Messaging Profile ID | Portal → Messaging → Profile details | KV config |
| Phone Number(s) | Portal → Numbers → My Numbers | KV config |
| Cloudflare Account ID | Dashboard → Workers → Overview (right sidebar) | Wrangler config |

## Step 7: Update Telnyx Webhook URL (After Worker Deployment)

After Plan 1-3 are complete and the Worker is deployed:

1. Go to Telnyx portal → **Messaging** → **Programmable Messaging**
2. Edit your messaging profile
3. Set **Webhook URL** to: `https://sms-gateway.<account>.workers.dev/webhook/telnyx`
4. Optionally set a **Failover URL** (could be a second Worker or a logging endpoint)
5. Save

---

# PLAN 1: Project Scaffold + Infrastructure

**Objective:** Initialize the Cloudflare Worker project, create D1 database and KV namespace, set up project structure, install dependencies, and configure wrangler.toml.

**Estimated time:** 15–20 minutes of Claude Code execution

## Instructions for Claude Code

```
You are setting up a Cloudflare Worker project for an SMS/MMS gateway. Follow these steps exactly.

### 1. Create the project

```bash
mkdir sms-gateway && cd sms-gateway
npm init -y
```

### 2. Install dependencies

```bash
npm install hono
npm install -D wrangler typescript @cloudflare/workers-types @types/node
npm install @modelcontextprotocol/sdk  # MCP SDK for tool definitions
```

### 3. Create tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "types": ["@cloudflare/workers-types"],
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "outDir": "dist",
    "rootDir": "src",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "noEmit": true,
    "jsx": "react-jsx",
    "jsxImportSource": "hono/jsx"
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist"]
}
```

### 4. Create wrangler.toml

```toml
name = "sms-gateway"
main = "src/index.ts"
compatibility_date = "2026-03-01"
compatibility_flags = ["nodejs_compat"]

[vars]
ENVIRONMENT = "production"

[[kv_namespaces]]
binding = "CONFIG"
id = "PLACEHOLDER_KV_ID"

[[d1_databases]]
binding = "DB"
database_name = "sms-gateway-db"
database_id = "PLACEHOLDER_D1_ID"
```

> After creating, run these commands and update wrangler.toml with the real IDs:
> ```bash
> wrangler kv namespace create CONFIG
> wrangler d1 create sms-gateway-db
> ```

### 5. Create the D1 schema file

Create `src/db/schema.sql` with the full schema from the Architecture section above (messages table + webhook_events table + all indexes).

### 6. Run D1 migration

```bash
wrangler d1 execute sms-gateway-db --file=src/db/schema.sql
```

### 7. Create project file structure

Create all files listed in the Project Structure section above as empty TypeScript files with appropriate exports (we'll implement in Plan 2).

### 8. Create the TypeScript Env type

In `src/types/index.ts`, define the `Env` interface as specified in the Environment Bindings section.

Also define all Telnyx-related types:

```typescript
// Telnyx webhook payload types
interface TelnyxWebhookEvent {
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

interface TelnyxMessagePayload {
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
  cc?: string[];  // Present in group messages — all participant numbers
  type: 'SMS' | 'MMS';
  group_message_id?: string;
}

interface TelnyxMedia {
  content_type: string;
  url: string;
  sha256?: string;
  size?: number;
}

// KV config types
interface ClientConfig {
  client_id: string;
  name: string;
  secret: string;
  phone_number: string;
  telnyx_messaging_profile_id: string;
  webhook_callback_url: string;
  active: boolean;
  created_at: string;
}

// API request/response types
interface SendSmsRequest {
  to: string;
  body: string;
  media_urls?: string[];
}

interface SendGroupRequest {
  to: string[];
  body: string;
  media_urls?: string[];
  subject?: string;
}

interface MessageResponse {
  success: boolean;
  message_id?: string;
  group_message_id?: string;
  from: string;
  to: string | string[];
  type: 'sms' | 'mms' | 'group_mms';
  error?: string;
}
```

### 9. Add npm scripts to package.json

```json
{
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "db:migrate": "wrangler d1 execute sms-gateway-db --file=src/db/schema.sql",
    "db:migrate:local": "wrangler d1 execute sms-gateway-db --local --file=src/db/schema.sql",
    "tail": "wrangler tail"
  }
}
```

### 10. Seed KV with initial client config

Create `scripts/setup-kv.ts`:

```typescript
// Run with: npx wrangler kv key put --namespace-id=<KV_ID> "client:clawdbot" '<json>'
// This script outputs the wrangler commands to run

const clients = [
  {
    client_id: "clawdbot",
    name: "Roux / OpenClaw",
    secret: "GENERATE_A_RANDOM_SECRET_HERE",
    phone_number: "+1XXXXXXXXXX",           // Fill in after purchasing
    telnyx_messaging_profile_id: "FILL_IN",  // Fill in from Telnyx portal
    webhook_callback_url: "https://FILL_IN", // Fill in with Roux's webhook URL
    active: true,
    created_at: new Date().toISOString()
  }
];

for (const client of clients) {
  const json = JSON.stringify(client);
  console.log(`wrangler kv key put --namespace-id=<KV_ID> "client:${client.client_id}" '${json}'`);
  console.log(`wrangler kv key put --namespace-id=<KV_ID> "phone:${client.phone_number}" '"${client.client_id}"'`);
  // Note: In production, hash the secret before storing the lookup key
  console.log(`wrangler kv key put --namespace-id=<KV_ID> "secret:${client.secret}" '"${client.client_id}"'`);
  console.log('');
}
```

### Validation

After completing Plan 1, verify:
- [ ] `npm run dev` starts the Worker locally without errors
- [ ] D1 tables are created (`wrangler d1 execute sms-gateway-db --local --command "SELECT name FROM sqlite_master WHERE type='table'"`)
- [ ] KV namespace exists (`wrangler kv namespace list`)
- [ ] All TypeScript files compile without errors
```

---

# PLAN 2: Core Gateway Logic

**Objective:** Implement all REST API endpoints, Telnyx service layer, auth middleware, webhook receiver with ED25519 verification, webhook forwarding, and D1 audit logging.

**Estimated time:** 30–45 minutes of Claude Code execution

## Instructions for Claude Code

```
You are implementing the core SMS gateway logic for a Cloudflare Worker. The project scaffold from Plan 1 is already in place. Implement each file as described below.

### 1. KV Config Helpers — `src/config/kv.ts`

Implement these functions:
- `getClientBySecret(kv: KVNamespace, secret: string): Promise<ClientConfig | null>`
  - Look up `secret:<secret>` in KV to get client_id, then fetch `client:<client_id>`
  - Return null if not found or client is not active
- `getClientByPhone(kv: KVNamespace, phone: string): Promise<ClientConfig | null>`
  - Look up `phone:<phone>` in KV to get client_id, then fetch `client:<client_id>`
- `getClientById(kv: KVNamespace, clientId: string): Promise<ClientConfig | null>`
  - Fetch `client:<clientId>` directly

All functions should parse the JSON stored in KV and return typed ClientConfig objects.

### 2. Auth Middleware — `src/services/auth.ts`

Create Hono middleware that:
- Extracts the gateway secret from `Authorization: Bearer <secret>` header
- Calls `getClientBySecret()` to validate
- If invalid: return 401 JSON response `{ error: "Unauthorized", message: "Invalid or missing gateway secret" }`
- If valid: store the ClientConfig on the Hono context (use `c.set('client', clientConfig)`) so downstream handlers can access it
- Export as `authMiddleware`

### 3. Telnyx Webhook Signature Verification — `src/services/webhook-verify.ts`

Implement ED25519 signature verification for Telnyx webhooks:

```typescript
export async function verifyTelnyxWebhook(
  body: string,
  signature: string,    // from telnyx-signature-ed25519 header
  timestamp: string,    // from telnyx-timestamp header
  publicKey: string     // Telnyx public key (base64 encoded)
): Promise<boolean>
```

The verification process:
1. Decode the base64 public key
2. Build the signed payload: `${timestamp}|${body}`
3. Decode the base64 signature
4. Use Web Crypto API (`crypto.subtle.verify`) with Ed25519 algorithm
   - Note: Cloudflare Workers support Ed25519 via the Web Crypto API with algorithm name "Ed25519"
   - Import the public key as `{ name: "Ed25519", namedCurve: "Ed25519" }` format "raw"
5. Also validate the timestamp is within 5 minutes of current time (replay protection)
6. Return true if signature is valid and timestamp is fresh

Important: If Web Crypto Ed25519 is not available in the Workers runtime, fall back to using the `tweetnacl` package (`npm install tweetnacl`) for Ed25519 verification. Check both approaches and use whichever works.

### 4. Telnyx Service Layer — `src/services/telnyx.ts`

Implement the Telnyx API client. Use raw `fetch()` — no SDK needed.

Base URL: `https://api.telnyx.com/v2`
Auth: `Authorization: Bearer <TELNYX_API_KEY>` header

Functions:

```typescript
// Send a single SMS or MMS
export async function sendMessage(
  apiKey: string,
  from: string,
  to: string,
  body: string,
  mediaUrls?: string[]
): Promise<{ message_id: string; type: 'sms' | 'mms' }>

// Send a group MMS
export async function sendGroupMessage(
  apiKey: string,
  from: string,
  to: string[],           // 2-8 recipients
  body: string,
  mediaUrls?: string[],
  subject?: string
): Promise<{ group_message_id: string; type: 'group_mms' }>

// Get message details
export async function getMessageStatus(
  apiKey: string,
  messageId: string
): Promise<{ status: string; updated_at: string }>
```

For `sendMessage`:
- POST to `/v2/messages`
- Body: `{ from, to, text: body, media_urls: mediaUrls }` (omit media_urls if not provided)

For `sendGroupMessage`:
- POST to `/v2/messages/group_mms`
- Body: `{ from, to, text: body, media_urls: mediaUrls, subject }` (omit optional fields if not provided)
- Validate: `to` must have 2-8 entries, throw error otherwise

For `getMessageStatus`:
- GET `/v2/messages/<messageId>`
- Note: Telnyx only keeps messages for 10 days via this endpoint

All functions should throw descriptive errors on non-2xx responses, including the Telnyx error body.

### 5. D1 Audit Logger — `src/db/queries.ts`

Implement:

```typescript
// Log an outbound message
export async function logOutboundMessage(
  db: D1Database,
  params: {
    id: string;
    telnyxMessageId: string;
    telnyxGroupMessageId?: string;
    clientId: string;
    messageType: 'sms' | 'mms' | 'group_mms';
    fromNumber: string;
    toNumbers: string[];
    body?: string;
    mediaUrls?: string[];
    status: string;
  }
): Promise<void>

// Log an inbound webhook event
export async function logWebhookEvent(
  db: D1Database,
  params: {
    id: string;
    telnyxEventId: string;
    eventType: string;
    clientId?: string;
    phoneNumber: string;
    signatureValid: boolean;
    forwarded: boolean;
    forwardStatus?: number;
    rawPayload: string;
  }
): Promise<void>

// Update message status (from delivery webhook)
export async function updateMessageStatus(
  db: D1Database,
  telnyxMessageId: string,
  status: string
): Promise<void>

// List messages for a client
export async function listMessages(
  db: D1Database,
  clientId: string,
  options: {
    limit?: number;
    offset?: number;
    direction?: 'inbound' | 'outbound' | 'all';
  }
): Promise<any[]>
```

Use parameterized queries (D1 prepared statements) for all operations. Generate UUIDs using `crypto.randomUUID()`.

### 6. Webhook Forwarder — `src/services/webhook-forward.ts`

```typescript
export async function forwardToClient(
  callbackUrl: string,
  payload: any
): Promise<{ status: number; success: boolean }>
```

- POST the Telnyx payload to the client's webhook callback URL
- Set `Content-Type: application/json`
- Add a custom header `X-SMS-Gateway: true` so the client can identify the source
- Timeout: 10 seconds (use AbortController)
- Return the HTTP status code
- Do NOT throw on non-2xx — return `{ status, success: false }` so we can log it

### 7. REST API Routes — `src/routes/api.ts`

Create a Hono sub-app with the auth middleware applied to all routes:

```typescript
import { Hono } from 'hono';

const api = new Hono<{ Bindings: Env }>();

// Apply auth middleware to all API routes
api.use('/*', authMiddleware);

// POST /api/send — Send SMS or MMS
api.post('/send', async (c) => {
  // 1. Parse request body as SendSmsRequest
  // 2. Get client config from context (set by auth middleware)
  // 3. Call sendMessage() with client's phone number as `from`
  // 4. Log to D1
  // 5. Return MessageResponse
});

// POST /api/send-group — Send group MMS
api.post('/send-group', async (c) => {
  // 1. Parse request body as SendGroupRequest
  // 2. Validate 2-8 recipients
  // 3. Get client config from context
  // 4. Call sendGroupMessage() with client's phone number
  // 5. Log to D1
  // 6. Return MessageResponse
});

// GET /api/status/:messageId — Check delivery status
api.get('/status/:messageId', async (c) => {
  // 1. Get messageId from params
  // 2. Try D1 first for cached status
  // 3. Fall back to Telnyx API
  // 4. Return status
});

// GET /api/messages — List recent messages
api.get('/messages', async (c) => {
  // 1. Parse query params (limit, offset, direction)
  // 2. Call listMessages() for the authenticated client
  // 3. Return array
});

export default api;
```

### 8. Webhook Routes — `src/routes/webhook.ts`

Create a Hono sub-app for webhook handling (NO auth middleware — uses Telnyx signature verification):

```typescript
const webhook = new Hono<{ Bindings: Env }>();

// POST /webhook/telnyx
webhook.post('/telnyx', async (c) => {
  const body = await c.req.text();
  const signature = c.req.header('telnyx-signature-ed25519') || '';
  const timestamp = c.req.header('telnyx-timestamp') || '';

  // 1. Verify ED25519 signature
  const isValid = await verifyTelnyxWebhook(
    body,
    signature,
    timestamp,
    c.env.TELNYX_PUBLIC_KEY
  );

  // 2. Parse the webhook body
  const event: TelnyxWebhookEvent = JSON.parse(body);

  // 3. Handle based on event type
  if (event.data.event_type === 'message.received') {
    // a. Determine which phone number received it
    const toNumber = event.data.payload.to[0]?.phone_number;
    // b. Look up client by phone number in KV
    const client = await getClientByPhone(c.env.CONFIG, toNumber);
    // c. Forward to client's webhook callback URL (async via waitUntil)
    if (client) {
      c.executionCtx.waitUntil(
        forwardToClient(client.webhook_callback_url, event.data)
          .then(result => {
            // Log the webhook event to D1
            return logWebhookEvent(c.env.DB, {
              id: crypto.randomUUID(),
              telnyxEventId: event.data.id,
              eventType: event.data.event_type,
              clientId: client.client_id,
              phoneNumber: toNumber,
              signatureValid: isValid,
              forwarded: result.success,
              forwardStatus: result.status,
              rawPayload: body
            });
          })
      );
    }
  }

  if (event.data.event_type === 'message.finalized') {
    // Update message status in D1
    c.executionCtx.waitUntil(
      updateMessageStatus(
        c.env.DB,
        event.data.payload.id,
        event.data.payload.to[0]?.status || 'unknown'
      )
    );
  }

  // 4. Always return 200 immediately (Telnyx requires fast response)
  return c.json({ received: true });
});

export default webhook;
```

### 9. Main Entry Point — `src/index.ts`

Wire everything together:

```typescript
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import api from './routes/api';
import webhook from './routes/webhook';

const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use('*', cors());
app.use('*', logger());

// Health check
app.get('/', (c) => c.json({
  service: 'sms-gateway',
  status: 'ok',
  version: '1.0.0'
}));

// Mount routes
app.route('/api', api);
app.route('/webhook', webhook);

// MCP will be added in Plan 3

export default app;
```

### Validation

After completing Plan 2, verify:
- [ ] `npm run dev` starts without errors
- [ ] `curl http://localhost:8787/` returns health check JSON
- [ ] `curl -X POST http://localhost:8787/api/send` without auth returns 401
- [ ] Auth middleware correctly validates against KV (test with local KV)
- [ ] Webhook signature verification works with test payloads
- [ ] D1 logging writes rows correctly (check with `wrangler d1 execute --local --command "SELECT * FROM messages"`)
```

---

# PLAN 3: MCP Server + Deploy

**Objective:** Add the MCP server endpoint, deploy to Cloudflare, set secrets, seed KV, update Telnyx webhook URL, and test end-to-end.

**Estimated time:** 20–30 minutes of Claude Code execution

## Instructions for Claude Code

```
You are adding an MCP server to the SMS gateway Worker and preparing for deployment. The core gateway logic from Plan 2 is already in place.

### 1. MCP Tool Definitions — `src/mcp/tools.ts`

Important context on Cloudflare MCP support:
- Cloudflare provides `createMcpHandler()` from their Agents SDK (package: `@cloudflare/agents`)
- For a stateless MCP server, use `createMcpHandler()` which handles Streamable HTTP transport
- If @cloudflare/agents is not available or the API has changed, fall back to implementing the MCP protocol manually using the `@modelcontextprotocol/sdk` package with a custom HTTP handler

Install the Cloudflare Agents SDK:
```bash
npm install @cloudflare/agents
```

If that doesn't work, install the MCP SDK directly:
```bash
npm install @modelcontextprotocol/sdk zod
```

Define the MCP tools. Each tool should:
1. Parse and validate input parameters using Zod schemas
2. Extract the gateway secret from the MCP connection context
3. Look up the client config from KV
4. Call the same Telnyx service functions used by the REST API
5. Log to D1
6. Return structured results

Tools to implement:

**send_sms**
- Input: `{ to: string, body: string, media_urls?: string[] }`
- Validates E.164 format for `to`
- Calls sendMessage() from telnyx.ts
- Returns: `{ message_id, from, to, type, status: "queued" }`

**send_group_message**
- Input: `{ to: string[], body: string, media_urls?: string[], subject?: string }`
- Validates 2-8 recipients, all E.164
- Calls sendGroupMessage() from telnyx.ts
- Returns: `{ group_message_id, from, to, type: "group_mms", status: "queued" }`

**check_delivery_status**
- Input: `{ message_id: string }`
- Queries D1 first, falls back to Telnyx API
- Returns: `{ message_id, status, updated_at }`

**list_recent_messages**
- Input: `{ limit?: number, direction?: "inbound" | "outbound" | "all", offset?: number }`
- Queries D1 for the authenticated client
- Returns: array of message records

### 2. MCP Auth for Connection Setup

The MCP server needs to authenticate incoming connections. Since MCP clients may have limited header support, we support two methods:

1. **Query parameter**: `https://sms-gateway.xxx.workers.dev/mcp?secret=<gateway_secret>`
2. **Custom header**: `X-Gateway-Secret: <gateway_secret>`

In the MCP handler setup, before processing any tool call:
- Extract the secret from query params or headers
- Look up the client in KV
- If not found or inactive, reject the connection
- Store the client config for use by tool implementations

### 3. Mount MCP Handler in index.ts

Add the MCP handler to the main Hono app. The MCP endpoint should be at `/mcp`.

Approach depends on which SDK is available:

**Option A: Using @cloudflare/agents createMcpHandler()**
```typescript
import { createMcpHandler } from '@cloudflare/agents';

// Create MCP server with tools
// Mount at /mcp route
app.all('/mcp', async (c) => {
  // Extract auth from query or header
  // Create MCP handler with tools bound to the authenticated client
  // Return handler response
});
```

**Option B: Manual MCP over HTTP (fallback)**
If the Cloudflare Agents SDK doesn't work as expected, implement MCP manually:
- Handle POST /mcp with JSON-RPC style messages
- Support `tools/list` → return tool definitions
- Support `tools/call` → execute the named tool
- Return proper MCP response format

### 4. Deploy to Cloudflare

```bash
# Set secrets
wrangler secret put TELNYX_API_KEY
# (paste your Telnyx API v2 key when prompted)

wrangler secret put TELNYX_PUBLIC_KEY
# (paste your Telnyx ED25519 public key when prompted)

# Deploy
wrangler deploy
```

The Worker will be live at: `https://sms-gateway.<account>.workers.dev`

### 5. Seed KV with Client Configs

After deployment, seed the KV store with initial client configurations:

```bash
# Generate a secure gateway secret for each client
# You can use: openssl rand -hex 32

# Seed the first client (Roux / OpenClaw)
wrangler kv key put --binding CONFIG "client:clawdbot" '{
  "client_id": "clawdbot",
  "name": "Roux / OpenClaw",
  "secret": "<GENERATED_SECRET>",
  "phone_number": "<TELNYX_PHONE_NUMBER>",
  "telnyx_messaging_profile_id": "<MESSAGING_PROFILE_ID>",
  "webhook_callback_url": "<ROUX_WEBHOOK_URL>",
  "active": true,
  "created_at": "2026-03-12T00:00:00Z"
}'

# Create secondary indexes
wrangler kv key put --binding CONFIG "phone:<TELNYX_PHONE_NUMBER>" '"clawdbot"'
wrangler kv key put --binding CONFIG "secret:<GENERATED_SECRET>" '"clawdbot"'
```

Repeat for additional clients (dreamer.com, etc.).

### 6. Update Telnyx Webhook URL

In the Telnyx portal:
1. Go to Messaging → Programmable Messaging
2. Edit your messaging profile
3. Set Webhook URL to: `https://sms-gateway.<account>.workers.dev/webhook/telnyx`
4. Save

### 7. End-to-End Testing

**Test 1: Health Check**
```bash
curl https://sms-gateway.<account>.workers.dev/
# Should return: { "service": "sms-gateway", "status": "ok", "version": "1.0.0" }
```

**Test 2: Auth rejection**
```bash
curl -X POST https://sms-gateway.<account>.workers.dev/api/send \
  -H "Content-Type: application/json" \
  -d '{"to": "+15551234567", "body": "test"}'
# Should return 401
```

**Test 3: Send SMS**
```bash
curl -X POST https://sms-gateway.<account>.workers.dev/api/send \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <GATEWAY_SECRET>" \
  -d '{"to": "+1YOUR_PHONE", "body": "Hello from SMS Gateway!"}'
# Should return success with message_id
```

**Test 4: Send Group Message**
```bash
curl -X POST https://sms-gateway.<account>.workers.dev/api/send-group \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <GATEWAY_SECRET>" \
  -d '{"to": ["+1PHONE1", "+1PHONE2"], "body": "Group test!"}'
# Should return success with group_message_id
```

**Test 5: Inbound Webhook**
- Send an SMS from your phone to the Telnyx number
- Check Worker logs: `wrangler tail`
- Verify the message was forwarded to the client's webhook URL
- Check D1: `wrangler d1 execute sms-gateway-db --command "SELECT * FROM webhook_events ORDER BY created_at DESC LIMIT 5"`

**Test 6: MCP Connection**
- Open Claude Desktop or another MCP client
- Add the MCP server: `https://sms-gateway.<account>.workers.dev/mcp?secret=<GATEWAY_SECRET>`
- Verify tools are listed (send_sms, send_group_message, check_delivery_status, list_recent_messages)
- Test sending a message via the MCP tool

**Test 7: Message History**
```bash
curl https://sms-gateway.<account>.workers.dev/api/messages?limit=10 \
  -H "Authorization: Bearer <GATEWAY_SECRET>"
# Should return the messages sent in previous tests
```

### Validation

After completing Plan 3, verify:
- [ ] Worker is deployed and health check returns 200
- [ ] Secrets are set (check with `wrangler secret list`)
- [ ] KV has client configs (check with `wrangler kv key list --binding CONFIG`)
- [ ] SMS sending works end-to-end
- [ ] Group messaging works end-to-end
- [ ] Inbound webhooks are received and forwarded
- [ ] MCP tools are discoverable and functional
- [ ] D1 audit log has entries for all operations
- [ ] Telnyx webhook URL is configured in the portal
```

---

## Integration Guide

### Connecting from Roux / OpenClaw

REST API:
```bash
curl -X POST https://sms-gateway.<account>.workers.dev/api/send \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <CLAWDBOT_GATEWAY_SECRET>" \
  -d '{"to": "+15551234567", "body": "Hello from Roux!"}'
```

MCP (in Claude Desktop / claude_desktop_config.json):
```json
{
  "mcpServers": {
    "sms-gateway": {
      "url": "https://sms-gateway.<account>.workers.dev/mcp?secret=<CLAWDBOT_GATEWAY_SECRET>"
    }
  }
}
```

If the MCP client doesn't support remote servers natively, use `mcp-remote`:
```json
{
  "mcpServers": {
    "sms-gateway": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://sms-gateway.<account>.workers.dev/mcp?secret=<CLAWDBOT_GATEWAY_SECRET>"
      ]
    }
  }
}
```

### Receiving Inbound Messages

Your client (Roux, dreamer, etc.) needs to expose a webhook endpoint that accepts POST requests. The gateway will forward Telnyx's payload to your configured `webhook_callback_url` with an added `X-SMS-Gateway: true` header.

Example webhook handler:
```typescript
app.post('/sms/inbound', (req, res) => {
  const { event_type, payload } = req.body;

  if (event_type === 'message.received') {
    const from = payload.from.phone_number;
    const text = payload.text;
    const media = payload.media;          // Array of {url, content_type}
    const cc = payload.cc;                // Group message participants (if group)

    // Process the inbound message...
    console.log(`SMS from ${from}: ${text}`);
  }

  res.status(200).send('OK');
});
```

### Adding a New Client

1. Generate a gateway secret: `openssl rand -hex 32`
2. Purchase a new Telnyx phone number and assign it to your messaging profile
3. Add KV entries:
   ```bash
   wrangler kv key put --binding CONFIG "client:<new_client_id>" '<json config>'
   wrangler kv key put --binding CONFIG "phone:<new_phone>" '"<new_client_id>"'
   wrangler kv key put --binding CONFIG "secret:<new_secret>" '"<new_client_id>"'
   ```
4. No redeployment needed — KV changes are live immediately

---

## Cost Estimate

| Component | Free Tier | Paid Tier ($5/mo Workers) |
|---|---|---|
| Cloudflare Workers | 100K req/day | 10M req/month |
| KV reads | 100K/day | 10M/month |
| KV writes | 1K/day | 1M/month |
| D1 reads | 5M/day | 25B/month |
| D1 writes | 100K/day | 50M/month |
| D1 storage | 5 GB | 5 GB (then $0.75/GB) |

Telnyx costs (separate):
- US local number: ~$1/month
- Outbound SMS: ~$0.004/segment
- Inbound SMS: ~$0.004/segment
- Outbound MMS: ~$0.015/message
- Inbound MMS: ~$0.015/message

For low-to-moderate volume (hundreds of messages/day), the free Cloudflare tier + Telnyx pay-as-you-go will cost under $5/month total.
