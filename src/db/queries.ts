import type { MessageRecord } from "../types/index.js";

export async function logOutboundMessage(
  db: D1Database,
  params: {
    id: string;
    clientId: string;
    messageType: "sms" | "mms" | "group_mms";
    fromNumber: string;
    toNumbers: string[];
    body?: string;
    mediaUrls?: string[];
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO messages (id, client_id, direction, message_type, from_number, to_numbers, body, media_urls, status)
       VALUES (?, ?, 'outbound', ?, ?, ?, ?, ?, 'pending')`
    )
    .bind(
      params.id,
      params.clientId,
      params.messageType,
      params.fromNumber,
      JSON.stringify(params.toNumbers),
      params.body ?? null,
      params.mediaUrls ? JSON.stringify(params.mediaUrls) : null
    )
    .run();
}

export async function updateOutboundMessageId(
  db: D1Database,
  id: string,
  telnyxMessageId: string,
  telnyxGroupMessageId: string | null,
  status: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE messages SET telnyx_message_id = ?, telnyx_group_message_id = ?, status = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(telnyxMessageId, telnyxGroupMessageId, status, id)
    .run();
}

export async function logInboundMessage(
  db: D1Database,
  params: {
    id: string;
    telnyxMessageId: string;
    clientId: string;
    messageType: "sms" | "mms" | "group_mms";
    fromNumber: string;
    toNumbers: string[];
    body?: string;
    mediaUrls?: string[];
    rawPayload: string;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO messages (id, telnyx_message_id, client_id, direction, message_type, from_number, to_numbers, body, media_urls, status, raw_payload)
       VALUES (?, ?, ?, 'inbound', ?, ?, ?, ?, ?, 'received', ?)`
    )
    .bind(
      params.id,
      params.telnyxMessageId,
      params.clientId,
      params.messageType,
      params.fromNumber,
      JSON.stringify(params.toNumbers),
      params.body ?? null,
      params.mediaUrls ? JSON.stringify(params.mediaUrls) : null,
      params.rawPayload
    )
    .run();
}

export async function logWebhookEvent(
  db: D1Database,
  params: {
    id: string;
    telnyxEventId: string;
    eventType: string;
    clientId?: string;
    phoneNumber: string;
    signatureValid: boolean;
    forwarded: boolean;
    forwardStatus?: number;
    rawPayload: string;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO webhook_events (id, telnyx_event_id, event_type, client_id, phone_number, signature_valid, forwarded, forward_status, raw_payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      params.id,
      params.telnyxEventId,
      params.eventType,
      params.clientId ?? null,
      params.phoneNumber,
      params.signatureValid ? 1 : 0,
      params.forwarded ? 1 : 0,
      params.forwardStatus ?? null,
      params.rawPayload
    )
    .run();
}

export async function updateMessageStatus(
  db: D1Database,
  telnyxMessageId: string,
  status: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE messages SET status = ?, updated_at = datetime('now')
       WHERE telnyx_message_id = ?`
    )
    .bind(status, telnyxMessageId)
    .run();
}

export async function setOutboundError(
  db: D1Database,
  id: string,
  error: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE messages SET status = 'failed', error = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(error, id)
    .run();
}

export async function getMessageByTelnyxId(
  db: D1Database,
  telnyxMessageId: string,
  clientId: string
): Promise<MessageRecord | null> {
  const result = await db
    .prepare(
      `SELECT * FROM messages WHERE telnyx_message_id = ? AND client_id = ?`
    )
    .bind(telnyxMessageId, clientId)
    .first<MessageRecord>();
  return result ?? null;
}

export async function listMessages(
  db: D1Database,
  clientId: string,
  options: {
    limit?: number;
    offset?: number;
    direction?: "inbound" | "outbound" | "all";
  } = {}
): Promise<MessageRecord[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  const direction = options.direction ?? "all";

  let query = `SELECT * FROM messages WHERE client_id = ?`;
  const bindings: unknown[] = [clientId];

  if (direction !== "all") {
    query += ` AND direction = ?`;
    bindings.push(direction);
  }

  query += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  bindings.push(limit, offset);

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<MessageRecord>();
  return result.results;
}
