# SMS Proxy Gateway

Multi-tenant SMS/MMS gateway on Cloudflare Workers. Connects AI agents and apps to SMS via [Telnyx](https://telnyx.com), exposing both a REST API and an [MCP](https://modelcontextprotocol.io) server.

Each client gets a dedicated phone number, a gateway secret, and isolated message history. Inbound messages are verified (Ed25519) and forwarded to a webhook as a clean JSON payload.

## Architecture

```
Client (Claude, API, etc.)
        │
        ▼
┌──────────────────────────┐
│   Cloudflare Worker       │
│                          │
│  /mcp     → MCP Server   │  ← Streamable HTTP transport
│  /api/*   → REST API     │  ← Bearer token auth
│  /webhook → Telnyx hooks │  ← Ed25519 signature verification
│                          │
│  KV: client configs       │
│  D1: message audit log    │
└──────────────────────────┘
        │
        ▼
    Telnyx API
```

## Features

- **Send SMS, MMS, and group MMS** — single unified endpoint, auto-detects type
- **MCP server** — connect Claude Desktop or any MCP client directly
- **REST API** — `POST /api/send`, `GET /api/status/:id`, `GET /api/messages`
- **Inbound message forwarding** — webhook receives from Telnyx, forwards clean payload to your URL
- **Multi-tenant** — each client has its own phone number, secret, and isolated message history
- **Message audit log** — all messages (inbound + outbound) logged to D1
- **Delivery status tracking** — via Telnyx webhooks and API fallback

## Prerequisites

- [Node.js](https://nodejs.org) 20+
- A [Cloudflare](https://cloudflare.com) account
- A [Telnyx](https://telnyx.com) account with:
  - An API key
  - A phone number with a messaging profile
  - The Ed25519 public key (for webhook verification)

## Setup

```bash
npm install
```

Copy the example files:

```bash
cp .dev.vars.example .dev.vars   # Telnyx keys for local dev
cp .env.example .env             # Cloudflare resource IDs (auto-created by deploy)
```

## Deploy

The deploy script is fully idempotent — run it as many times as you want:

```bash
./scripts/deploy.sh
```

It will:

1. Create D1 database and KV namespace (or reuse existing)
2. Run type checks and tests
3. Prompt for Telnyx secrets (skips if already set)
4. Apply D1 migrations
5. Deploy the worker

## Add a Client

```bash
./scripts/seed-kv.sh
```

The script will:

1. Fetch your active phone numbers from Telnyx
2. Show which are available and which are already configured
3. Generate a gateway secret
4. Write the client config to KV

At the end it prints everything you need: the secret, MCP URL, REST API curl example, and the Telnyx webhook URL to configure.

Re-running for the same phone number overwrites the existing config (useful for updating the webhook URL).

## Usage

### MCP (Claude Desktop)

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "sms": {
      "url": "https://sms-mcp-gateway.<subdomain>.workers.dev/mcp?secret=<your-secret>"
    }
  }
}
```

Available tools:

| Tool | Description |
|------|-------------|
| `send_message` | Send SMS/MMS/group MMS. Pass `to`, `body`, and optionally `media_urls`. |
| `check_delivery_status` | Check delivery status by message ID. |
| `list_recent_messages` | List recent messages with optional direction filter. |

### REST API

All endpoints require `Authorization: Bearer <secret>`.

**Send a message:**

```bash
curl -X POST https://sms-mcp-gateway.<subdomain>.workers.dev/api/send \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <secret>' \
  -d '{"to": "+15551234567", "body": "Hello!"}'
```

**Send MMS with media:**

```bash
curl -X POST https://sms-mcp-gateway.<subdomain>.workers.dev/api/send \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <secret>' \
  -d '{"to": "+15551234567", "body": "Check this out", "media_urls": ["https://example.com/image.jpg"]}'
```

**Send group MMS:**

```bash
curl -X POST https://sms-mcp-gateway.<subdomain>.workers.dev/api/send \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <secret>' \
  -d '{"to": ["+15551234567", "+15559876543"], "body": "Group message"}'
```

**Check delivery status:**

```bash
curl https://sms-mcp-gateway.<subdomain>.workers.dev/api/status/<message-id> \
  -H 'Authorization: Bearer <secret>'
```

**List recent messages:**

```bash
curl 'https://sms-mcp-gateway.<subdomain>.workers.dev/api/messages?limit=20&direction=inbound' \
  -H 'Authorization: Bearer <secret>'
```

### Inbound Messages

When someone texts your Telnyx number, the gateway verifies the webhook signature and forwards a clean payload to your client's webhook URL:

```json
{
  "message_id": "50010838-6b40-4ca3-b964-6ffb9af91f18",
  "from": "+15588991122",
  "to": "+15049991122",
  "text": "Hey, are you around?",
  "media": [],
  "type": "sms",
  "received_at": "2026-03-13T17:04:49.999+00:00"
}
```

Set the webhook URL in Telnyx Portal under Messaging > Profile > Webhook URL:

```
https://sms-mcp-gateway.<subdomain>.workers.dev/webhook/telnyx
```

## Local Development

```bash
# Apply migrations locally
npm run db:migrate:local

# Start dev server
npm run dev
```

Put your Telnyx keys in `.dev.vars`:

```
TELNYX_API_KEY=KEY...
TELNYX_PUBLIC_KEY=...
```

## Testing

```bash
npm test
```

## Project Structure

```
src/
  index.ts              # Hono app, route mounting, MCP handler
  routes/
    api.ts              # REST endpoints (send, status, messages)
    webhook.ts          # Telnyx webhook handler
  services/
    auth.ts             # Bearer token auth middleware
    telnyx.ts           # Telnyx API client
    webhook-verify.ts   # Ed25519 signature verification
    webhook-forward.ts  # Forward inbound messages to client webhooks
  mcp/
    auth.ts             # MCP auth (Bearer or ?secret= query param)
    tools.ts            # MCP tool definitions
  config/
    kv.ts               # KV lookups (client by secret, phone, ID)
  db/
    queries.ts          # D1 queries (log messages, update status)
  types/
    index.ts            # TypeScript interfaces
scripts/
  deploy.sh             # Idempotent deploy script
  seed-kv.sh            # Interactive client setup
migrations/
  0001_initial-schema.sql
```

## License

ISC
