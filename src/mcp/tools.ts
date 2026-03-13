import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ClientConfig } from "../types/index.js";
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

/**
 * Create a new McpServer instance with all tools registered.
 * Must be called per-request (SDK prevents reusing connected servers).
 */
export function createMcpServer(env: Env, client: ClientConfig): McpServer {
  const server = new McpServer({
    name: "sms-proxy-gateway",
    version: "0.1.0",
  });

  // --- send_message ---
  server.tool(
    "send_message",
    "Send an SMS, MMS, or group MMS message. Single recipient = SMS/MMS, 2-8 recipients = group MMS.",
    {
      to: z
        .union([z.string(), z.array(z.string())])
        .describe("E.164 phone number(s). Single string or array of 1-8 numbers."),
      body: z
        .string()
        .optional()
        .describe("Message text. Required unless media_urls is provided."),
      media_urls: z
        .array(z.string())
        .optional()
        .describe("URLs of media to attach (upgrades to MMS)."),
      subject: z
        .string()
        .optional()
        .describe("Subject line (only for group MMS with 2+ recipients)."),
    },
    async ({ to, body, media_urls, subject }) => {
      const recipients = Array.isArray(to) ? to : [to];

      // Validate recipients
      if (recipients.length === 0) {
        return { content: [{ type: "text", text: "Error: At least one recipient is required" }], isError: true };
      }
      if (recipients.length > 8) {
        return { content: [{ type: "text", text: "Error: Maximum 8 recipients allowed" }], isError: true };
      }
      for (const number of recipients) {
        if (!E164_REGEX.test(number)) {
          return { content: [{ type: "text", text: `Error: Invalid E.164 phone number: ${number}` }], isError: true };
        }
      }

      // Validate body or media
      if (!body && (!media_urls || media_urls.length === 0)) {
        return { content: [{ type: "text", text: "Error: Either body text or media_urls is required" }], isError: true };
      }

      const messageId = crypto.randomUUID();
      const messageType =
        recipients.length > 1
          ? ("group_mms" as const)
          : media_urls?.length
            ? ("mms" as const)
            : ("sms" as const);

      // Log pending message before calling Telnyx
      try {
        await logOutboundMessage(env.DB, {
          id: messageId,
          clientId: client.client_id,
          messageType,
          fromNumber: client.phone_number,
          toNumbers: recipients,
          body,
          mediaUrls: media_urls,
        });
      } catch {
        console.error("Failed to log pending message to D1");
      }

      // Call Telnyx
      try {
        const result = await sendMessage(
          env.TELNYX_API_KEY,
          client.phone_number,
          recipients.length === 1 ? recipients[0] : recipients,
          body ?? "",
          {
            mediaUrls: media_urls,
            subject,
            messagingProfileId: client.telnyx_messaging_profile_id,
          }
        );

        // Update D1 with Telnyx ID
        try {
          await updateOutboundMessageId(
            env.DB,
            messageId,
            result.message_id ?? result.group_message_id ?? "",
            result.group_message_id ?? null,
            "queued"
          );
        } catch {
          console.error("Failed to update message with Telnyx ID");
        }

        const response = {
          message_id: result.message_id,
          group_message_id: result.group_message_id,
          from: client.phone_number,
          to: recipients.length === 1 ? recipients[0] : recipients,
          type: result.type,
          status: "queued",
        };

        return { content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }] };
      } catch (err) {
        const errorMessage =
          err instanceof TelnyxApiError
            ? err.message
            : "Unknown error sending message";

        try {
          await setOutboundError(env.DB, messageId, errorMessage);
        } catch {
          console.error("Failed to log send error to D1");
        }

        return { content: [{ type: "text", text: `Error: ${errorMessage}` }], isError: true };
      }
    }
  );

  // --- check_delivery_status ---
  server.tool(
    "check_delivery_status",
    "Check the delivery status of a previously sent message.",
    {
      message_id: z.string().describe("The Telnyx message ID to check."),
    },
    async ({ message_id }) => {
      // Try D1 first (scoped by client_id)
      const record = await getMessageByTelnyxId(env.DB, message_id, client.client_id);

      if (record) {
        const response = {
          message_id,
          status: record.status,
          updated_at: record.updated_at,
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }] };
      }

      // Fallback to Telnyx API
      try {
        const result = await getTelnyxStatus(env.TELNYX_API_KEY, message_id);
        const response = {
          message_id,
          status: result.status,
          updated_at: result.updated_at,
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }] };
      } catch (err) {
        if (err instanceof TelnyxApiError && err.statusCode === 404) {
          return { content: [{ type: "text", text: "Error: Message not found" }], isError: true };
        }
        return { content: [{ type: "text", text: "Error: Failed to fetch message status" }], isError: true };
      }
    }
  );

  // --- list_recent_messages ---
  server.tool(
    "list_recent_messages",
    "List recent SMS/MMS messages for this client, with optional filtering by direction.",
    {
      limit: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe("Number of messages to return (default 20, max 100)."),
      direction: z
        .enum(["inbound", "outbound", "all"])
        .optional()
        .describe("Filter by message direction (default: all)."),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Pagination offset (default 0)."),
    },
    async ({ limit, direction, offset }) => {
      const messages = await listMessages(env.DB, client.client_id, {
        limit: limit ?? 20,
        offset: offset ?? 0,
        direction: direction ?? "all",
      });

      const response = {
        count: messages.length,
        messages,
      };

      return { content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }] };
    }
  );

  return server;
}
