import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import app from "../src/index";

// Apply D1 migration before tests
beforeAll(async () => {
  const migration = `
    CREATE TABLE IF NOT EXISTS messages (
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
    CREATE TABLE IF NOT EXISTS webhook_events (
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
  `;
  for (const stmt of migration.split(";").filter((s) => s.trim())) {
    await env.DB.prepare(stmt).run();
  }
});

describe("Health check", () => {
  it("responds with status ok", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request("http://localhost/"), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      service: "sms-proxy-gateway",
      status: "ok",
      version: "0.1.0",
    });
  });
});

describe("Auth middleware", () => {
  it("returns 401 without Authorization header", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/api/send", { method: "POST" }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(401);
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("returns 401 with invalid Bearer token", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/api/send", {
        method: "POST",
        headers: { Authorization: "Bearer invalid-secret" },
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(401);
  });
});

describe("Input validation", () => {
  // Seed a test client in KV for auth
  async function seedTestClient() {
    const secret = "test-gateway-secret";
    const encoder = new TextEncoder();
    const hashBuffer = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(secret)
    );
    const hash = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const config = {
      client_id: "test-client",
      name: "Test Client",
      secret,
      phone_number: "+15551234567",
      telnyx_messaging_profile_id: "mp_test",
      webhook_callback_url: "https://example.com/webhook",
      active: true,
      created_at: new Date().toISOString(),
    };

    await env.CONFIG.put("client:test-client", JSON.stringify(config));
    await env.CONFIG.put(`secret:${hash}`, JSON.stringify("test-client"));
    await env.CONFIG.put(`phone:+15551234567`, JSON.stringify("test-client"));

    return secret;
  }

  it("returns 400 for invalid E.164 number", async () => {
    const secret = await seedTestClient();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/api/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ to: "not-a-number", body: "Hello" }),
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  it("returns 400 for >8 recipients", async () => {
    const secret = await seedTestClient();
    const ctx = createExecutionContext();
    const numbers = Array.from({ length: 9 }, (_, i) => `+1555000000${i}`);
    const res = await app.fetch(
      new Request("http://localhost/api/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ to: numbers, body: "Hello" }),
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(400);
  });

  it("returns 400 for empty body and no media_urls", async () => {
    const secret = await seedTestClient();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/api/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ to: "+15559876543" }),
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(400);
  });
});

describe("Webhook endpoint", () => {
  it("returns 200 for invalid signature (but does not process)", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/webhook/telnyx", {
        method: "POST",
        headers: {
          "telnyx-signature-ed25519": "invalidsignature",
          "telnyx-timestamp": "0",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ data: { event_type: "test" } }),
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { received: boolean };
    expect(body.received).toBe(true);
  });
});

describe("Messages listing", () => {
  async function seedAndAuth() {
    const secret = "test-gateway-secret";
    const encoder = new TextEncoder();
    const hashBuffer = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(secret)
    );
    const hash = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const config = {
      client_id: "test-client",
      name: "Test Client",
      secret,
      phone_number: "+15551234567",
      telnyx_messaging_profile_id: "mp_test",
      webhook_callback_url: "https://example.com/webhook",
      active: true,
      created_at: new Date().toISOString(),
    };

    await env.CONFIG.put("client:test-client", JSON.stringify(config));
    await env.CONFIG.put(`secret:${hash}`, JSON.stringify("test-client"));
    return secret;
  }

  it("returns empty messages list for new client", async () => {
    const secret = await seedAndAuth();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/api/messages", {
        headers: { Authorization: `Bearer ${secret}` },
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: unknown[] };
    expect(body.messages).toEqual([]);
  });
});

describe("MCP endpoint", () => {
  async function seedTestClient() {
    const secret = "test-gateway-secret";
    const encoder = new TextEncoder();
    const hashBuffer = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(secret)
    );
    const hash = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const config = {
      client_id: "test-client",
      name: "Test Client",
      secret,
      phone_number: "+15551234567",
      telnyx_messaging_profile_id: "mp_test",
      webhook_callback_url: "https://example.com/webhook",
      active: true,
      created_at: new Date().toISOString(),
    };

    await env.CONFIG.put("client:test-client", JSON.stringify(config));
    await env.CONFIG.put(`secret:${hash}`, JSON.stringify("test-client"));
    return secret;
  }

  it("returns 401 without auth", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/mcp", { method: "POST" }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("returns 401 with invalid secret query param", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/mcp?secret=bad-secret", { method: "POST" }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(401);
  });

  it("authenticates with valid Bearer header", async () => {
    const secret = await seedTestClient();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "initialize",
          id: 1,
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
          },
        }),
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    // Should not be 401 — MCP handler processes the request
    expect(res.status).not.toBe(401);
  });

  it("authenticates with valid secret query param", async () => {
    const secret = await seedTestClient();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`http://localhost/mcp?secret=${secret}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "initialize",
          id: 1,
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
          },
        }),
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).not.toBe(401);
  });
});
