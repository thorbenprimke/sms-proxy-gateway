import type { ClientConfig } from "../types/index.js";

async function hashSecret(secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(secret);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchClient(
  kv: KVNamespace,
  clientId: string
): Promise<ClientConfig | null> {
  const raw = await kv.get(`client:${clientId}`);
  if (!raw) return null;
  const config: ClientConfig = JSON.parse(raw);
  if (!config.active) return null;
  return config;
}

export async function getClientBySecret(
  kv: KVNamespace,
  secret: string
): Promise<ClientConfig | null> {
  const hash = await hashSecret(secret);
  const clientId = await kv.get(`secret:${hash}`);
  if (!clientId) return null;
  return fetchClient(kv, JSON.parse(clientId));
}

export async function getClientByPhone(
  kv: KVNamespace,
  phone: string
): Promise<ClientConfig | null> {
  const clientId = await kv.get(`phone:${phone}`);
  if (!clientId) return null;
  return fetchClient(kv, JSON.parse(clientId));
}

export async function getClientById(
  kv: KVNamespace,
  clientId: string
): Promise<ClientConfig | null> {
  return fetchClient(kv, clientId);
}
