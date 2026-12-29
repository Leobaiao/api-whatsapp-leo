export type InstanceStatus =
  | 'CREATED'
  | 'QR_PENDING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'LOGGED_OUT'
  | 'BANNED'
  | 'PAUSED';

export type WebhookEventType =
  | 'message.received'
  | 'button.reply'
  | 'message.sent'
  | 'message.status'
  | 'instance.status'
  | 'queue.throttled'
  | 'contact.opted_out';

export interface InstanceLimits {
  minDelay: number;
  maxDelay: number;
  perMinute: number;
  perHour: number;
  perDay: number;
  newChatsPerDay: number;
  typingIndicator: boolean;
}

export const DEFAULT_INSTANCE_LIMITS: InstanceLimits = {
  minDelay: 3,
  maxDelay: 8,
  perMinute: 15,
  perHour: 200,
  perDay: 1000,
  newChatsPerDay: 50,
  typingIndicator: true,
};

export type ApiMode = 'zapi' | 'altapi';

export interface InstanceRecord {
  id: string;
  token_hash: string;
  name: string;
  api_mode: ApiMode;
  metadata: Record<string, unknown> | null;
  status: InstanceStatus;
  phone: string | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  webhook_events: WebhookEventType[] | null;
  buttons_enabled: boolean;
  limits: InstanceLimits;
  last_error: string | null;
  first_connected_at: Date | null;
  connected_since: Date | null;
  worker_id: string | null;
  worker_lock_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type QueueMessageType =
  | 'text'
  | 'image'
  | 'document'
  | 'audio'
  | 'video'
  | 'location'
  | 'contact'
  | 'reaction'
  | 'button_list'
  | 'button_actions'
  | 'option_list';

export interface QueuedJobRecord {
  id: string;
  instance_id: string;
  phone: string;
  type: QueueMessageType;
  payload: Record<string, unknown>;
  client_ref: string | null;
  status: 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED' | 'CANCELLED';
  attempts: number;
  error_message: string | null;
  scheduled_for: Date;
  created_at: Date;
  processed_at: Date | null;
}

export interface WebhookDeliveryRecord {
  id: string;
  instance_id: string;
  conversation_key: string;
  event: WebhookEventType;
  url: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'PROCESSING' | 'DELIVERED' | 'FAILED';
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  next_retry_at: Date;
  created_at: Date;
  delivered_at: Date | null;
}

export interface FallbackMenuOption {
  id: string;
  label: string;
}

export interface FallbackMenuRecord {
  id: string;
  instance_id: string;
  phone: string;
  options_map: Record<string, FallbackMenuOption>;
  expires_at: Date;
  created_at: Date;
}

export interface DailyTestRunRecord {
  id: string;
  run_date: string;
  instance_id: string;
  target_phone: string;
  uc03_ok: boolean;
  uc11_ok: boolean;
  uc12_ok: boolean;
  uc14_ok: boolean;
  uc15_ok: boolean;
  buttons_failed: boolean;
  alert_sent: boolean;
  details: Record<string, unknown>;
  created_at: Date;
}

export interface WorkerCommandRecord {
  id: string;
  target_worker_id: string;
  instance_id: string;
  command: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'DONE' | 'ERROR';
  result: Record<string, unknown> | null;
  error_message: string | null;
  created_at: Date;
  completed_at: Date | null;
}

export type CampaignStatus = 'DRAFT' | 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
export type CampaignMessageType = 'text' | 'image' | 'document' | 'video' | 'audio' | 'buttons';
export type CampaignRecipientStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'SKIPPED_OPTOUT'
  | 'CANCELLED';

export interface CampaignButton {
  label: string;
  value: string;
}

export interface CampaignRecord {
  id: string;
  instance_id: string;
  name: string;
  status: CampaignStatus;
  message_type: CampaignMessageType;
  template_text: string;
  media_url: string | null;
  media_mime: string | null;
  media_filename: string | null;
  buttons: CampaignButton[];
  min_delay_sec: number;
  max_delay_sec: number;
  scheduled_at: Date | null;
  window_start: string | null;
  window_end: string | null;
  timezone: string;
  respect_opt_out: boolean;
  next_dispatch_at: Date;
  last_error: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface CampaignRecipientRecord {
  id: string;
  campaign_id: string;
  phone: string;
  name: string | null;
  variables: Record<string, string>;
  status: CampaignRecipientStatus;
  rendered_text: string | null;
  queue_id: string | null;
  error_message: string | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  read_at: Date | null;
  created_at: Date;
}

export interface CampaignCounts {
  total: number;
  pending: number;
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  skippedOptout: number;
  cancelled: number;
}

export interface CampaignWithStats extends CampaignRecord {
  instance_name: string | null;
  instance_status: InstanceStatus | null;
  instance_first_connected_at: Date | null;
  instance_last_error: string | null;
  counts: CampaignCounts;
}
