---
title: "Core Gateway Logic"
type: feat
status: completed
date: 2026-03-13
origin: docs/pre-plans/sms-proxy-gateway-pre-plan.md
---

# Core Gateway Logic (Phase 2)

## Overview

Implement all business logic for the SMS/MMS gateway: REST API endpoints, Telnyx service layer, auth middleware with SHA-256 secret hashing, webhook receiver with ED25519 signature verification, webhook forwarding, and D1 audit logging. This builds on the Phase 1 scaffold (see `docs/plans/2026-03-13-feat-project-scaffold-infrastructure-plan.md`).

## Pre-Plan Critique & Key Changes

The pre-plan's Phase 2 (lines 754–1099 of `docs/pre-plans/sms-proxy-gateway-pre-plan.md`) is detailed but has several gaps identified by SpecFlow analysis:

### Security Fixes

| Pre-Plan Issue | Fix | Why |
|---|---|---|
| Webhook signature `isValid` is computed but never gates processing | **Reject invalid signatures** — return 200 but skip all processing, log with `signature_valid: false` | Without this gate, forged webhooks can trigger forwarding to client callback URLs |
| GET /api/status/:messageId has no ownership check | **Scope by client_id** — D1 query must include `AND client_id = ?` | Prevents cross-tenant data access |
| No input validation on REST endpoints | **Add E.164 validation, body limits, media_urls validation** | Malformed requests should return clear 400 errors, not pass through to Telnyx |

### Data Integrity Fixes

| Pre-Plan Issue | Fix | Why |
|---|---|---|
| Race condition: `message.finalized` webhook can arrive before outbound message is logged to D1 | **Log BEFORE Telnyx call** with status "pending", update after | Ensures D1 row exists when delivery webhook arrives |
| Inbound messages not logged to `messages` table | **Insert inbound messages** during `message.received` handling | The schema supports `direction: 'inbound'`, the `listMessages` API accepts `direction` filter, but no code path inserts inbound rows |
| Unknown phone numbers on inbound webhooks are silently dropped | **Log webhook_event with `client_id: null`** | Enables debugging misconfigured phone numbers |
| Unhandled webhook event types are silently ignored | **Log all events to webhook_events**, only process known types | Observability for events like `message.sent`, `message.sending_failed` |

### API Design Fixes

| Pre-Plan Issue | Fix | Why |
|---|---|---|
| Separate `/api/send` and `/api/send-group` endpoints | **Unify into single `POST /api/send`** — `to` accepts `string \| string[]`, auto-detects SMS vs group MMS by recipient count | Simpler API surface. 1 recipient = SMS/MMS. 2-8 = group MMS. >8 = 400 error. Also simplifies Phase 3 MCP to a single `send_message` tool. |
| No consistent error response shape (auth returns `{error, message}`, sends return `MessageResponse`) | **Define `ErrorResponse` type**: `{ success: false, error: { code: string, message: string } }` | Clients need a consistent contract to parse errors |
| `listMessages` returns `Promise<any[]>` | **Define `MessageRecord` type** matching D1 row shape | Type safety across the API layer |
| No pagination defaults/limits | **Default limit 50, max 100, default offset 0** | Prevents unbounded queries |
| `getClientBySecret` hashing boundary unclear | **Hash inside `getClientBySecret`** — function receives raw secret, hashes internally | Encapsulates the hashing logic in one place |

### Clarifications from Pre-Plan

| Question | Decision |
|---|---|
| Is there one Telnyx API key or per-client? | **One shared key** from `c.env.TELNYX_API_KEY` — all clients use the gateway owner's Telnyx account |
| Should D1 write failures block the response? | **No** — outbound send returns success if Telnyx accepted the message, D1 failure is logged but non-blocking. For webhooks, D1 writes are already in `waitUntil`. |
| CORS configuration? | **Remove wildcard CORS** from webhook routes. Keep CORS on API routes but this is a server-to-server gateway, so it's optional. |
| `tweetnacl` for Ed25519? | **Not needed** — Cloudflare Workers Web Crypto API supports Ed25519 natively (confirmed by Phase 1 research) |

## Technical Approach

### Implementation Order

The components have dependencies, so implementation order matters:

```
1. src/types/index.ts     ← Add ErrorResponse, MessageRecord types
2. src/config/kv.ts       ← KV helpers (no deps)
3. src/services/auth.ts   ← Auth middleware (depends on kv.ts)
4. src/db/queries.ts      ← D1 query helpers (no deps)
5. src/services/telnyx.ts ← Telnyx API client (no deps)
6. src/services/webhook-verify.ts  ← ED25519 verification (no deps)
7. src/services/webhook-forward.ts ← Webhook forwarder (no deps)
8. src/routes/api.ts      ← REST routes (depends on 2-5)
9. src/routes/webhook.ts  ← Webhook routes (depends on 2, 4, 6, 7)
10. src/index.ts          ← Wire routes (depends on 8, 9)
11. tests/                ← Tests for all components
```

### Component Details

#### 1. Additional Types — `src/types/index.ts`

Add to existing types file. Also **replace** `SendSmsRequest` and `SendGroupRequest` with a unified `SendRequest`:

```typescript
// Unified send request (replaces SendSmsRequest + SendGroupRequest)
export interface SendRequest {
  to: string | string[];   // single number or array of 1-8
  body: string;
  media_urls?: string[];
  subject?: string;         // only for group MMS (2+ recipients)
}

// Consistent error response
export interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
  };
}

// D1 message record (matches messages table schema)
export interface MessageRecord {
  id: string;
  telnyx_message_id: string | null;
  telnyx_group_message_id: string | null;
  client_id: string;
  direction: "outbound" | "inbound";
  message_type: "sms" | "mms" | "group_mms";
  from_number: string;
  to_numbers: string; // JSON array
  body: string | null;
  media_urls: string | null; // JSON array
  status: string | null;
  telnyx_cost: string | null;
  webhook_forwarded_at: string | null;
  webhook_forward_status: number | null;
  raw_payload: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// Hono context variables set by auth middleware
export interface AppVariables {
  client: ClientConfig;
}
```

#### 2. KV Config Helpers — `src/config/kv.ts`

```typescript
export async function getClientBySecret(
  kv: KVNamespace,
  secret: string
): Promise<ClientConfig | null>
// 1. SHA-256 hash the raw secret
// 2. KV.get("secret:<hash>") → client_id
// 3. KV.get("client:<client_id>") → parse JSON as ClientConfig
// 4. Return null if not found or client.active === false

export async function getClientByPhone(
  kv: KVNamespace,
  phone: string
): Promise<ClientConfig | null>
// KV.get("phone:<phone>") → client_id → KV.get("client:<client_id>")

export async function getClientById(
  kv: KVNamespace,
  clientId: string
): Promise<ClientConfig | null>
// KV.get("client:<clientId>") → parse JSON
```

The SHA-256 hashing helper should be a private function within this module.

#### 3. Auth Middleware — `src/services/auth.ts`

```typescript
export const authMiddleware: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}>
```

- Extract `Authorization: Bearer <secret>` header
- Call `getClientBySecret(c.env.CONFIG, secret)` (raw secret — function hashes internally)
- On failure: return 401 with `ErrorResponse` shape
- On success: `c.set("client", clientConfig)`, call `next()`

#### 4. D1 Audit Logger — `src/db/queries.ts`

Functions:

- **`logOutboundMessage(db, params)`** — INSERT into messages with status "pending"
- **`logInboundMessage(db, params)`** — INSERT into messages with direction "inbound" **(NEW — not in pre-plan)**
- **`logWebhookEvent(db, params)`** — INSERT into webhook_events
- **`updateMessageStatus(db, telnyxMessageId, status)`** — UPDATE messages SET status WHERE telnyx_message_id
- **`updateOutboundMessageId(db, id, telnyxMessageId, status)`** — UPDATE the pending message with the Telnyx message_id after successful send **(NEW — supports the log-before-send pattern)**
- **`listMessages(db, clientId, options)`** — SELECT from messages with pagination, returns `MessageRecord[]`
- **`getMessageByTelnyxId(db, telnyxMessageId, clientId)`** — For status check endpoint **(NEW)**

All use D1 prepared statements. UUIDs via `crypto.randomUUID()`.

#### 5. Telnyx Service Layer — `src/services/telnyx.ts`

Unified send function that auto-detects SMS vs group MMS based on recipient count:

```typescript
export class TelnyxApiError extends Error {
  constructor(
    public statusCode: number,
    public errorBody: unknown,
    message: string
  ) {
    super(message);
  }
}

// Unified send — auto-detects SMS/MMS vs group MMS by recipient count
export async function sendMessage(
  apiKey: string,
  from: string,
  to: string | string[],   // single number or array
  body: string,
  options?: {
    mediaUrls?: string[];
    subject?: string;        // only for group MMS
    messagingProfileId?: string;
  }
): Promise<{ message_id?: string; group_message_id?: string; type: 'sms' | 'mms' | 'group_mms' }>
```

Logic:
- Normalize `to` to array
- If 1 recipient: POST `/v2/messages` → SMS (or MMS if `mediaUrls` present)
- If 2-8 recipients: POST `/v2/messages/group_mms` → always group MMS
- If >8: throw validation error (don't call Telnyx)

Additional functions (unchanged from pre-plan):
- `getMessageStatus(apiKey, messageId)` — GET `/v2/messages/{id}`

Input validation:
- E.164 format check (`/^\+[1-9]\d{1,14}$/`) for all phone numbers
- All functions throw `TelnyxApiError` on non-2xx responses

#### 6. ED25519 Webhook Verification — `src/services/webhook-verify.ts`

Use Cloudflare Workers' native Web Crypto API (no tweetnacl):

```typescript
export async function verifyTelnyxWebhook(
  body: string,
  signature: string,     // base64 from telnyx-signature-ed25519 header
  timestamp: string,     // from telnyx-timestamp header
  publicKey: string      // base64 Telnyx public key
): Promise<boolean>
```

Steps:
1. Check timestamp is within 300 seconds (5 min) of now — replay protection
2. Base64-decode the public key
3. Import as CryptoKey: `crypto.subtle.importKey("raw", decoded, { name: "Ed25519" }, false, ["verify"])`
4. Build signed payload: `${timestamp}|${body}` encoded as UTF-8
5. Base64-decode the signature
6. `crypto.subtle.verify("Ed25519", key, signature, payload)`
7. Return boolean — never throw (caller decides how to handle)

#### 7. Webhook Forwarder — `src/services/webhook-forward.ts`

As specified in pre-plan. Key details:
- 10-second timeout via `AbortController`
- `X-SMS-MCP-Gateway: true` header (updated name to match project rename)
- Catch all errors (network, timeout, etc.) — return `{ status: 0, success: false }` on exception
- Never throw

#### 8. REST API Routes — `src/routes/api.ts`

Hono sub-app with auth middleware on all routes. Unified send endpoint (no separate `/send-group`).

**POST /api/send** — Unified send endpoint:

Request body:
```typescript
{
  to: string | string[];     // single number or array of 1-8 numbers
  body: string;              // message text (required unless media_urls provided)
  media_urls?: string[];     // optional — upgrades to MMS
  subject?: string;          // optional — only for group MMS (2+ recipients)
}
```

Flow:
1. Validate: E.164 format for all `to` numbers, non-empty `body` or `media_urls`, max 8 recipients
2. Get client from context (set by auth middleware)
3. Generate UUID, INSERT pending message to D1
4. Call unified `sendMessage()` with `c.env.TELNYX_API_KEY` and client's phone number
5. UPDATE D1 record with telnyx_message_id and status "queued"
6. On Telnyx error: UPDATE D1 record with status "failed" and error message
7. Return `MessageResponse`

Response auto-populates `type` based on what was sent: `"sms"`, `"mms"`, or `"group_mms"`.

**GET /api/status/:messageId:**
1. Query D1 by `telnyx_message_id` AND `client_id` (ownership check)
2. If found, return cached status
3. If not found in D1, try Telnyx API fallback
4. Return status

**GET /api/messages:**
1. Parse `limit` (default 50, max 100), `offset` (default 0), `direction` (default "all")
2. Call `listMessages()` scoped to authenticated client
3. Return `MessageRecord[]`

#### 9. Webhook Routes — `src/routes/webhook.ts`

Key changes from pre-plan:

**POST /webhook/telnyx:**
1. Read body, signature, timestamp headers
2. Verify ED25519 signature
3. **If signature invalid**: log webhook_event with `signature_valid: false`, return 200 (stop processing)
4. Parse event body
5. **For ALL event types**: log to webhook_events via `waitUntil`
6. **For `message.received`**: look up client by phone → if found, forward to callback URL + insert inbound message to `messages` table. If not found, log with `client_id: null`.
7. **For `message.finalized`**: update message status in D1 via `waitUntil`
8. Return `{ received: true }` immediately

#### 10. Wire `src/index.ts`

```typescript
app.route("/api", api);
app.route("/webhook", webhook);
```

Remove CORS from webhook routes (or scope CORS only to `/api/*`).

### Testing Strategy

Tests should cover:

**Unit tests (mocked dependencies):**
- `kv.ts` — mock KVNamespace, test lookup chains, inactive client handling
- `auth.ts` — mock KV, test valid/invalid/missing Bearer tokens
- `webhook-verify.ts` — test with known Ed25519 key pair, replay protection
- `telnyx.ts` — mock fetch, test success/error responses, input validation
- `queries.ts` — use real D1 via vitest pool workers, test all CRUD operations
- `webhook-forward.ts` — mock fetch, test timeout, success, failure paths

**Integration tests (via @cloudflare/vitest-pool-workers):**
- Health check endpoint
- POST /api/send without auth → 401
- POST /api/send with valid auth → (mocked Telnyx) → 200 + D1 row created
- POST /webhook/telnyx with valid signature → processes correctly
- POST /webhook/telnyx with invalid signature → 200 but no forwarding
- GET /api/messages returns only authenticated client's messages

## System-Wide Impact

### Interaction Graph

```
POST /api/send
  → authMiddleware → KV.get (2 lookups) → c.set("client")
  → route handler → D1 INSERT (pending) → Telnyx API POST → D1 UPDATE (queued/failed)
  → return response

POST /webhook/telnyx
  → verifyTelnyxWebhook → crypto.subtle.verify
  → if valid + message.received:
    → KV.get (phone lookup) → KV.get (client lookup)
    → waitUntil: forwardToClient → HTTP POST to client callback
    → waitUntil: D1 INSERT (webhook_event) + D1 INSERT (inbound message)
  → if valid + message.finalized:
    → waitUntil: D1 UPDATE (message status)
  → return 200
```

### Error & Failure Propagation

| Layer | Error Type | Handling |
|---|---|---|
| KV lookup | KV.get returns null | Auth: 401. Webhook: log with client_id null |
| Telnyx API | Non-2xx response | Throw `TelnyxApiError`, route handler catches and returns error to client, D1 status set to "failed" |
| D1 write | D1 statement failure | Outbound: try/catch, log error, still return Telnyx success to client. Webhook: inside waitUntil, failure is silent. |
| Webhook forward | Network error/timeout | Return `{ status: 0, success: false }`, logged to webhook_events |
| Ed25519 verify | Crypto error | Return false, treated same as invalid signature |

### State Lifecycle Risks

**Outbound send flow:**
1. D1 INSERT with status "pending" (row exists)
2. Telnyx API call
3. D1 UPDATE with telnyx_message_id + status "queued"

If step 2 fails: D1 row stays "pending" with no telnyx_message_id → client gets error response. Row is harmless but orphaned.

If step 3 fails: Message was sent by Telnyx but D1 still shows "pending". The `message.finalized` webhook will update it later. Minor inconsistency window.

**Inbound webhook flow:**
All D1 writes are in `waitUntil` — if the worker is killed before they complete, webhook_events and inbound messages may be lost. This is acceptable for Phase 2; a queue-based approach could be added later.

### API Surface Parity

| Functionality | REST API | MCP (Phase 3) |
|---|---|---|
| Send SMS/MMS/Group | POST /api/send | `send_message` tool |
| Check Status | GET /api/status/:id | `check_delivery_status` tool |
| List Messages | GET /api/messages | `list_recent_messages` tool |

Unified endpoint means Phase 3 needs only one `send_message` MCP tool instead of two. Phase 3 tools should reuse the same service layer functions (telnyx.ts, queries.ts) — do not duplicate logic.

## Acceptance Criteria

### Functional Requirements

- [x] POST /api/send without auth returns 401 with `ErrorResponse` shape
- [x] POST /api/send with single `to` string sends SMS via Telnyx, returns `MessageResponse`, creates D1 row
- [x] POST /api/send with single `to` + `media_urls` sends MMS
- [x] POST /api/send with `to` array of 2-8 numbers sends group MMS
- [x] POST /api/send with `to` array of >8 numbers returns 400
- [x] POST /api/send with invalid E.164 `to` returns 400
- [x] POST /api/send with empty body and no media_urls returns 400
- [x] GET /api/status/:messageId returns status scoped to authenticated client
- [x] GET /api/status/:messageId for another client's message returns 404
- [x] GET /api/messages returns paginated results scoped to authenticated client
- [x] GET /api/messages?direction=inbound returns inbound messages
- [x] POST /webhook/telnyx with valid Ed25519 signature processes event
- [x] POST /webhook/telnyx with invalid signature returns 200 but skips processing
- [x] Inbound `message.received` forwards to client callback URL
- [x] Inbound `message.received` logs to both webhook_events and messages tables
- [x] Inbound webhook for unknown phone number logs with client_id null
- [x] `message.finalized` updates message status in D1
- [x] All webhook events are logged to webhook_events regardless of type
- [x] Health check at `/` still returns `{ service: "sms-mcp-gateway", status: "ok" }`

### Non-Functional Requirements

- [x] All D1 queries use prepared statements (no string interpolation)
- [x] Ed25519 verification uses native Web Crypto API (no tweetnacl)
- [x] Webhook handler returns 200 within <50ms (processing via waitUntil)
- [x] Webhook forwarder times out at 10 seconds
- [x] Error responses follow consistent `ErrorResponse` shape
- [x] TypeScript compiles with zero errors (`npm run type-check`)

### Quality Gates

- [x] All existing tests continue to pass
- [x] New unit tests for each service module
- [x] Integration tests for key API flows (auth, send, webhook)
- [x] `npm run test` passes

## Dependencies & Risks

**Dependencies:**
- Phase 1 scaffold must be complete (done)
- Telnyx API key and public key needed in `.dev.vars` for integration testing
- KV must be seeded with at least one test client for manual testing

**Risks:**
- Ed25519 key import format may differ from what Telnyx provides — need to test with real Telnyx public key
- D1 `waitUntil` writes may be lost if worker is killed — acceptable for Phase 2
- Telnyx API response format assumptions need validation against real responses

## Sources & References

### Origin

- **Pre-plan document:** [docs/pre-plans/sms-proxy-gateway-pre-plan.md](../pre-plans/sms-proxy-gateway-pre-plan.md) — Phase 2 (lines 754–1099). Key changes: signature verification now gates processing, outbound messages logged before Telnyx call, inbound messages logged to messages table, consistent error response shape, ownership-scoped status checks.

### Phase 1 Plan

- [docs/plans/2026-03-13-feat-project-scaffold-infrastructure-plan.md](2026-03-13-feat-project-scaffold-infrastructure-plan.md) — established secret hashing strategy (SHA-256), project structure, type definitions, test framework.

### Research Findings

- Cloudflare Workers Web Crypto API supports Ed25519 natively (algorithm name: `"Ed25519"`, import format: `"raw"`)
- Telnyx webhook signature format: base64-encoded Ed25519 signature over `timestamp|body`
- Telnyx webhook headers: `telnyx-signature-ed25519`, `telnyx-timestamp`
- Hono middleware pattern: `c.set()` / `c.get()` for passing auth state through context
- D1 prepared statements: `db.prepare("SELECT ...").bind(param1, param2).all()`
