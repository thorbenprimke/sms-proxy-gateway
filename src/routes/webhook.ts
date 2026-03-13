import { Hono } from "hono";
import type { TelnyxWebhookEvent } from "../types/index.js";
import { verifyTelnyxWebhook } from "../services/webhook-verify.js";
import { forwardToClient } from "../services/webhook-forward.js";
import { getClientByPhone } from "../config/kv.js";
import {
  logWebhookEvent,
  logInboundMessage,
  updateMessageStatus,
} from "../db/queries.js";

const webhook = new Hono<{ Bindings: Env }>();

webhook.post("/telnyx", async (c) => {
  const body = await c.req.text();
  const signature = c.req.header("telnyx-signature-ed25519") ?? "";
  const timestamp = c.req.header("telnyx-timestamp") ?? "";

  // Verify ED25519 signature
  const isValid = await verifyTelnyxWebhook(
    body,
    signature,
    timestamp,
    c.env.TELNYX_PUBLIC_KEY
  );

  // If invalid, log and stop processing
  if (!isValid) {
    c.executionCtx.waitUntil(
      logWebhookEvent(c.env.DB, {
        id: crypto.randomUUID(),
        telnyxEventId: "unknown",
        eventType: "signature_invalid",
        phoneNumber: "",
        signatureValid: false,
        forwarded: false,
        rawPayload: body,
      }).catch(() => {})
    );
    return c.json({ received: true });
  }

  // Parse event
  let event: TelnyxWebhookEvent;
  try {
    event = JSON.parse(body) as TelnyxWebhookEvent;
  } catch {
    return c.json({ received: true });
  }

  const eventType = event.data.event_type;
  const toNumber = event.data.payload?.to?.[0]?.phone_number ?? "";

  // Handle message.received — forward to client + log inbound message
  if (eventType === "message.received") {
    const client = await getClientByPhone(c.env.CONFIG, toNumber);

    c.executionCtx.waitUntil(
      (async () => {
        let forwarded = false;
        let forwardStatus: number | undefined;

        if (client) {
          const payload = event.data.payload;
          const mediaUrls = payload.media?.map((m) => m.url);
          const cleanPayload = {
            message_id: payload.id,
            from: payload.from.phone_number,
            to: payload.to[0]?.phone_number ?? "",
            text: payload.text || "",
            media: mediaUrls?.length ? mediaUrls : [],
            type: payload.type?.toLowerCase() || "sms",
            received_at: payload.received_at,
          };
          const result = await forwardToClient(
            client.webhook_callback_url,
            cleanPayload
          );
          forwarded = result.success;
          forwardStatus = result.status;

          // Log inbound message to messages table
          await logInboundMessage(c.env.DB, {
            id: crypto.randomUUID(),
            telnyxMessageId: payload.id,
            clientId: client.client_id,
            messageType: payload.group_message_id
              ? "group_mms"
              : payload.type === "MMS"
                ? "mms"
                : "sms",
            fromNumber: payload.from.phone_number,
            toNumbers: payload.to.map((t) => t.phone_number),
            body: payload.text || undefined,
            mediaUrls: mediaUrls?.length ? mediaUrls : undefined,
            rawPayload: body,
          }).catch(() => {});
        }

        // Log webhook event (always, even for unknown phone numbers)
        await logWebhookEvent(c.env.DB, {
          id: crypto.randomUUID(),
          telnyxEventId: event.data.id,
          eventType,
          clientId: client?.client_id,
          phoneNumber: toNumber,
          signatureValid: true,
          forwarded,
          forwardStatus,
          rawPayload: body,
        }).catch(() => {});
      })()
    );

    return c.json({ received: true });
  }

  // Handle message.finalized — update message status
  if (eventType === "message.finalized") {
    c.executionCtx.waitUntil(
      (async () => {
        await updateMessageStatus(
          c.env.DB,
          event.data.payload.id,
          event.data.payload.to[0]?.status ?? "unknown"
        ).catch(() => {});

        await logWebhookEvent(c.env.DB, {
          id: crypto.randomUUID(),
          telnyxEventId: event.data.id,
          eventType,
          phoneNumber: toNumber,
          signatureValid: true,
          forwarded: false,
          rawPayload: body,
        }).catch(() => {});
      })()
    );

    return c.json({ received: true });
  }

  // All other event types — just log
  c.executionCtx.waitUntil(
    logWebhookEvent(c.env.DB, {
      id: crypto.randomUUID(),
      telnyxEventId: event.data.id,
      eventType,
      phoneNumber: toNumber,
      signatureValid: true,
      forwarded: false,
      rawPayload: body,
    }).catch(() => {})
  );

  return c.json({ received: true });
});

export default webhook;
