import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors());
app.use("*", logger());

app.get("/", (c) =>
  c.json({
    service: "sms-mcp-gateway",
    status: "ok",
    version: "0.1.0",
  })
);

// Routes will be mounted in Phase 2:
// app.route('/api', api);
// app.route('/webhook', webhook);

export default app;
