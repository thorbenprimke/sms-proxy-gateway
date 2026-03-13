// Telnyx webhook payload types

export interface TelnyxWebhookEvent {
  data: {
    event_type: string;
    id: string;
    occurred_at: string;
    payload: TelnyxMessagePayload;
    record_type: string;
  };
  meta: {
    attempt: number;
    delivered_to: string;
  };
}

export interface TelnyxMessagePayload {
  direction: "inbound" | "outbound";
  encoding: string;
  from: {
    carrier: string;
    line_type: string;
    phone_number: string;
    status: string;
  };
  id: string;
  media: TelnyxMedia[];
  messaging_profile_id: string;
  text: string;
  to: {
    carrier: string;
    line_type: string;
    phone_number: string;
    status: string;
  }[];
  cc?: string[];
  type: "SMS" | "MMS";
  group_message_id?: string;
  received_at: string;
}

export interface TelnyxMedia {
  content_type: string;
  url: string;
  sha256?: string;
  size?: number;
}

// KV config types

export interface ClientConfig {
  client_id: string;
  name: string;
  secret: string;
  phone_number: string;
  telnyx_messaging_profile_id: string;
  webhook_callback_url: string;
  active: boolean;
  created_at: string;
}

// API request types

export interface SendRequest {
  to: string | string[];
  body: string;
  media_urls?: string[];
  subject?: string;
}

// API response types

export interface MessageResponse {
  success: boolean;
  message_id?: string;
  group_message_id?: string;
  from: string;
  to: string | string[];
  type: "sms" | "mms" | "group_mms";
}

export interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
  };
}

// D1 message record (matches messages table schema)

export interface MessageRecord {
  id: string;
  telnyx_message_id: string | null;
  telnyx_group_message_id: string | null;
  client_id: string;
  direction: "outbound" | "inbound";
  message_type: "sms" | "mms" | "group_mms";
  from_number: string;
  to_numbers: string;
  body: string | null;
  media_urls: string | null;
  status: string | null;
  telnyx_cost: string | null;
  webhook_forwarded_at: string | null;
  webhook_forward_status: number | null;
  raw_payload: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// Hono context variables set by auth middleware

export interface AppVariables {
  client: ClientConfig;
}
