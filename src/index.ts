import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import api from "./routes/api.js";
import webhook from "./routes/webhook.js";

const app = new Hono<{ Bindings: Env }>();

// CORS only on API routes (webhook is server-to-server)
app.use("/api/*", cors());
app.use("*", logger());

// Health check
app.get("/", (c) =>
  c.json({
    service: "sms-mcp-gateway",
    status: "ok",
    version: "0.1.0",
  })
);

// Mount routes
app.route("/api", api);
app.route("/webhook", webhook);

export default app;
