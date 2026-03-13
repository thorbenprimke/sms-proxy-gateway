const FORWARD_TIMEOUT_MS = 10_000;

export async function forwardToClient(
  callbackUrl: string,
  payload: unknown
): Promise<{ status: number; success: boolean }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

    const res = await fetch(callbackUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SMS-MCP-Gateway": "true",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    return {
      status: res.status,
      success: res.ok,
    };
  } catch {
    return {
      status: 0,
      success: false,
    };
  }
}
