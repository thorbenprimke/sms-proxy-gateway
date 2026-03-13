const TELNYX_BASE_URL = "https://api.telnyx.com/v2";
const E164_REGEX = /^\+[1-9]\d{1,14}$/;

export class TelnyxApiError extends Error {
  constructor(
    public statusCode: number,
    public errorBody: unknown,
    message: string
  ) {
    super(message);
    this.name = "TelnyxApiError";
  }
}

function validateE164(phone: string): void {
  if (!E164_REGEX.test(phone)) {
    throw new Error(`Invalid E.164 phone number: ${phone}`);
  }
}

async function telnyxRequest(
  apiKey: string,
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<unknown> {
  const res = await fetch(`${TELNYX_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const responseBody = await res.json();

  if (!res.ok) {
    throw new TelnyxApiError(
      res.status,
      responseBody,
      `Telnyx API error (${res.status}): ${JSON.stringify(responseBody)}`
    );
  }

  return responseBody;
}

export async function sendMessage(
  apiKey: string,
  from: string,
  to: string | string[],
  body: string,
  options?: {
    mediaUrls?: string[];
    subject?: string;
    messagingProfileId?: string;
  }
): Promise<{
  message_id?: string;
  group_message_id?: string;
  type: "sms" | "mms" | "group_mms";
}> {
  const recipients = Array.isArray(to) ? to : [to];

  validateE164(from);
  for (const number of recipients) {
    validateE164(number);
  }

  if (recipients.length === 0) {
    throw new Error("At least one recipient is required");
  }

  if (recipients.length > 8) {
    throw new Error("Maximum 8 recipients allowed");
  }

  if (recipients.length === 1) {
    // Single recipient: SMS or MMS
    const payload: Record<string, unknown> = {
      from,
      to: recipients[0],
      text: body,
    };
    if (options?.mediaUrls?.length) {
      payload.media_urls = options.mediaUrls;
    }
    if (options?.messagingProfileId) {
      payload.messaging_profile_id = options.messagingProfileId;
    }

    const result = (await telnyxRequest(apiKey, "POST", "/messages", payload)) as {
      data: { id: string };
    };

    return {
      message_id: result.data.id,
      type: options?.mediaUrls?.length ? "mms" : "sms",
    };
  }

  // 2-8 recipients: group MMS
  const payload: Record<string, unknown> = {
    from,
    to: recipients,
    text: body,
  };
  if (options?.mediaUrls?.length) {
    payload.media_urls = options.mediaUrls;
  }
  if (options?.subject) {
    payload.subject = options.subject;
  }
  if (options?.messagingProfileId) {
    payload.messaging_profile_id = options.messagingProfileId;
  }

  const result = (await telnyxRequest(
    apiKey,
    "POST",
    "/messages/group_mms",
    payload
  )) as { data: { id: string } };

  return {
    group_message_id: result.data.id,
    type: "group_mms",
  };
}

export async function getMessageStatus(
  apiKey: string,
  messageId: string
): Promise<{ status: string; updated_at: string }> {
  const result = (await telnyxRequest(
    apiKey,
    "GET",
    `/messages/${encodeURIComponent(messageId)}`
  )) as {
    data: {
      to: { status: string }[];
      updated_at: string;
    };
  };

  return {
    status: result.data.to[0]?.status ?? "unknown",
    updated_at: result.data.updated_at,
  };
}
