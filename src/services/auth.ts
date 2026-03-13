import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../types/index.js";
import { getClientBySecret } from "../config/kv.js";

export const authMiddleware: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = async (c, next) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return c.json(
      {
        success: false,
        error: {
          code: "UNAUTHORIZED",
          message: "Missing or invalid Authorization header",
        },
      },
      401
    );
  }

  const secret = authHeader.slice(7);
  const client = await getClientBySecret(c.env.CONFIG, secret);

  if (!client) {
    return c.json(
      {
        success: false,
        error: {
          code: "UNAUTHORIZED",
          message: "Invalid or inactive gateway secret",
        },
      },
      401
    );
  }

  c.set("client", client);
  await next();
};
