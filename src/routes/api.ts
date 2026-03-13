import { Hono } from "hono";
import type { AppVariables, SendRequest } from "../types/index.js";
import { authMiddleware } from "../services/auth.js";
import {
  sendMessage,
  getMessageStatus as getTelnyxStatus,
  TelnyxApiError,
} from "../services/telnyx.js";
import {
  logOutboundMessage,
  updateOutboundMessageId,
  setOutboundError,
  getMessageByTelnyxId,
  listMessages,
} from "../db/queries.js";

const E164_REGEX = /^\+[1-9]\d{1,14}$/;

const api = new Hono<{ Bindings: Env; Variables: AppVariables }>();

api.use("/*", authMiddleware);

// POST /api/send — Unified send endpoint (SMS, MMS, or group MMS)
api.post("/send", async (c) => {
  let body: SendRequest;
  try {
    body = await c.req.json<SendRequest>();
  } catch {
    return c.json(
      {
        success: false,
        error: { code: "BAD_REQUEST", message: "Invalid JSON body" },
      },
      400
    );
  }

  // Normalize recipients
  const recipients = Array.isArray(body.to) ? body.to : [body.to];

  // Validate recipients
  if (recipients.length === 0) {
    return c.json(
      {
        success: false,
        error: { code: "BAD_REQUEST", message: "At least one recipient is required" },
      },
      400
    );
  }
  if (recipients.length > 8) {
    return c.json(
      {
        success: false,
        error: { code: "BAD_REQUEST", message: "Maximum 8 recipients allowed" },
      },
      400
    );
  }
  for (const number of recipients) {
    if (!E164_REGEX.test(number)) {
      return c.json(
        {
          success: false,
          error: {
            code: "BAD_REQUEST",
            message: `Invalid E.164 phone number: ${number}`,
          },
        },
        400
      );
    }
  }

  // Validate body or media
  if (!body.body && (!body.media_urls || body.media_urls.length === 0)) {
    return c.json(
      {
        success: false,
        error: {
          code: "BAD_REQUEST",
          message: "Either body text or media_urls is required",
        },
      },
      400
    );
  }

  const client = c.get("client");
  const messageId = crypto.randomUUID();
  const messageType =
    recipients.length > 1
      ? "group_mms" as const
      : body.media_urls?.length
        ? "mms" as const
        : "sms" as const;

  // Log pending message before calling Telnyx (prevents race condition)
  try {
    await logOutboundMessage(c.env.DB, {
      id: messageId,
      clientId: client.client_id,
      messageType,
      fromNumber: client.phone_number,
      toNumbers: recipients,
      body: body.body,
      mediaUrls: body.media_urls,
    });
  } catch {
    // D1 failure is non-blocking — log but continue
    console.error("Failed to log pending message to D1");
  }

  // Call Telnyx
  try {
    const result = await sendMessage(
      c.env.TELNYX_API_KEY,
      client.phone_number,
      recipients.length === 1 ? recipients[0] : recipients,
      body.body ?? "",
      {
        mediaUrls: body.media_urls,
        subject: body.subject,
        messagingProfileId: client.telnyx_messaging_profile_id,
      }
    );

    // Update D1 with Telnyx ID
    try {
      await updateOutboundMessageId(
        c.env.DB,
        messageId,
        result.message_id ?? result.group_message_id ?? "",
        result.group_message_id ?? null,
        "queued"
      );
    } catch {
      console.error("Failed to update message with Telnyx ID");
    }

    return c.json({
      success: true,
      message_id: result.message_id,
      group_message_id: result.group_message_id,
      from: client.phone_number,
      to: recipients.length === 1 ? recipients[0] : recipients,
      type: result.type,
    });
  } catch (err) {
    // Update D1 with error
    const errorMessage =
      err instanceof TelnyxApiError
        ? err.message
        : "Unknown error sending message";

    try {
      await setOutboundError(c.env.DB, messageId, errorMessage);
    } catch {
      console.error("Failed to log send error to D1");
    }

    if (err instanceof TelnyxApiError) {
      return c.json(
        {
          success: false,
          error: {
            code: "TELNYX_ERROR",
            message: errorMessage,
          },
        },
        502
      );
    }

    return c.json(
      {
        success: false,
        error: {
          code: "INTERNAL_ERROR",
          message: errorMessage,
        },
      },
      500
    );
  }
});

// GET /api/status/:messageId — Check delivery status (scoped by client)
api.get("/status/:messageId", async (c) => {
  const telnyxMessageId = c.req.param("messageId");
  const client = c.get("client");

  // Try D1 first (scoped by client_id)
  const record = await getMessageByTelnyxId(
    c.env.DB,
    telnyxMessageId,
    client.client_id
  );

  if (record) {
    return c.json({
      message_id: telnyxMessageId,
      status: record.status,
      updated_at: record.updated_at,
    });
  }

  // Fallback to Telnyx API
  try {
    const result = await getTelnyxStatus(
      c.env.TELNYX_API_KEY,
      telnyxMessageId
    );
    return c.json({
      message_id: telnyxMessageId,
      status: result.status,
      updated_at: result.updated_at,
    });
  } catch (err) {
    if (err instanceof TelnyxApiError && err.statusCode === 404) {
      return c.json(
        {
          success: false,
          error: { code: "NOT_FOUND", message: "Message not found" },
        },
        404
      );
    }
    return c.json(
      {
        success: false,
        error: {
          code: "TELNYX_ERROR",
          message: "Failed to fetch message status",
        },
      },
      502
    );
  }
});

// GET /api/messages — List recent messages (scoped by client)
api.get("/messages", async (c) => {
  const client = c.get("client");
  const limit = parseInt(c.req.query("limit") ?? "50", 10);
  const offset = parseInt(c.req.query("offset") ?? "0", 10);
  const direction = c.req.query("direction") as
    | "inbound"
    | "outbound"
    | "all"
    | undefined;

  const messages = await listMessages(c.env.DB, client.client_id, {
    limit: isNaN(limit) ? 50 : limit,
    offset: isNaN(offset) ? 0 : offset,
    direction: direction ?? "all",
  });

  return c.json({ messages });
});

export default api;
