import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { createMcpHandler } from "agents/mcp";
import api from "./routes/api.js";
import webhook from "./routes/webhook.js";
import { createMcpServer } from "./mcp/tools.js";
import { getMcpClient } from "./mcp/auth.js";

const app = new Hono<{ Bindings: Env }>();

// CORS only on API routes (webhook and MCP are server-to-server)
app.use("/api/*", cors());
app.use("*", logger());

// Health check
app.get("/", (c) =>
  c.json({
    service: "sms-proxy-gateway",
    status: "ok",
    version: "0.1.0",
  })
);

// Mount routes
app.route("/api", api);
app.route("/webhook", webhook);

// MCP endpoint — Streamable HTTP transport
app.all("/mcp", async (c) => {
  const client = await getMcpClient(c.req.raw, c.env.CONFIG);
  if (!client) {
    return c.json(
      {
        success: false,
        error: {
          code: "UNAUTHORIZED",
          message: "Missing or invalid gateway secret",
        },
      },
      401
    );
  }

  const server = createMcpServer(c.env, client);
  const handler = createMcpHandler(server);
  return handler(c.req.raw, c.env, c.executionCtx as ExecutionContext<unknown>);
});

export default app;
