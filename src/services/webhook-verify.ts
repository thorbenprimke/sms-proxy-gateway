const TIMESTAMP_TOLERANCE_SECONDS = 300; // 5 minutes

export async function verifyTelnyxWebhook(
  body: string,
  signature: string,
  timestamp: string,
  publicKey: string
): Promise<boolean> {
  try {
    // Replay protection: check timestamp is within tolerance
    const eventTime = parseInt(timestamp, 10);
    if (isNaN(eventTime)) return false;

    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - eventTime) > TIMESTAMP_TOLERANCE_SECONDS) {
      return false;
    }

    // Decode the base64 public key
    const publicKeyBytes = base64ToUint8Array(publicKey);

    // Import as Ed25519 CryptoKey
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    // Build signed payload: timestamp|body
    const encoder = new TextEncoder();
    const payload = encoder.encode(`${timestamp}|${body}`);

    // Decode the base64 signature
    const signatureBytes = base64ToUint8Array(signature);

    // Verify
    const isValid = await crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      signatureBytes,
      payload
    );

    return isValid;
  } catch {
    // Any crypto error = treat as invalid
    return false;
  }
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
