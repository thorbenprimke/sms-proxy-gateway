import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import app from "../src/index";

describe("Health check", () => {
  it("responds with status ok", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request("http://localhost/"), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      service: "sms-mcp-gateway",
      status: "ok",
      version: "0.1.0",
    });
  });
});
