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

export interface SendSmsRequest {
  to: string;
  body: string;
  media_urls?: string[];
}

export interface SendGroupRequest {
  to: string[];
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
  error?: string;
}
