import type { ClientConfig } from "../types/index.js";
import { getClientBySecret } from "../config/kv.js";

/**
 * Extract gateway secret from the MCP request.
 * Supports: Authorization: Bearer <secret> (preferred) or ?secret=<secret> (fallback).
 */
export async function getMcpClient(
  request: Request,
  kv: KVNamespace
): Promise<ClientConfig | null> {
  let secret: string | null = null;

  // Prefer Authorization header
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    secret = authHeader.slice(7);
  }

  // Fallback to query parameter
  if (!secret) {
    const url = new URL(request.url);
    secret = url.searchParams.get("secret");
  }

  if (!secret) return null;

  return getClientBySecret(kv, secret);
}
