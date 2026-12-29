import crypto from 'node:crypto';
import type { DbPool } from './client.js';
import { getPool, withTransaction } from './client.js';
import {
  DEFAULT_INSTANCE_LIMITS,
  type ApiMode,
  type CampaignButton,
  type CampaignCounts,
  type CampaignMessageType,
  type CampaignRecipientRecord,
  type CampaignRecipientStatus,
  type CampaignRecord,
  type CampaignStatus,
  type CampaignWithStats,
  type DailyTestRunRecord,
  type FallbackMenuOption,
  type FallbackMenuRecord,
  type InstanceLimits,
  type InstanceRecord,
  type InstanceStatus,
  type QueueMessageType,
  type QueuedJobRecord,
  type WebhookDeliveryRecord,
  type WebhookEventType,
  type WorkerCommandRecord,
} from '../types/domain.js';

export interface InstanceSummary extends InstanceRecord {
  sent_today: number;
  queue_size: number;
  recent_error_rate: number;
}

export interface InstanceMetrics {
  instanceId: string;
  name: string;
  status: InstanceStatus;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  queue: number;
  recentErrorRate: number;
}

export class GatewayRepository {
  constructor(private readonly pool: DbPool = getPool()) {}

  // ---------------- Instances ----------------

  async createInstance(params: {
    id: string;
    tokenHash: string;
    name: string;
    apiMode?: ApiMode;
    metadata?: Record<string, unknown> | null;
    webhookUrl?: string | null;
    webhookSecret?: string | null;
    webhookEvents?: WebhookEventType[] | null;
    limits?: Partial<InstanceLimits>;
  }): Promise<InstanceRecord> {
    const limits: InstanceLimits = { ...DEFAULT_INSTANCE_LIMITS, ...(params.limits ?? {}) };
    const { rows } = await this.pool.query<InstanceRecord>(
      `INSERT INTO instances (id, token_hash, name, api_mode, metadata, webhook_url, webhook_secret, webhook_events, limits)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb)
       RETURNING *`,
      [
        params.id,
        params.tokenHash,
        params.name,
        params.apiMode ?? 'zapi',
        params.metadata ? JSON.stringify(params.metadata) : null,
        params.webhookUrl ?? null,
        params.webhookSecret ?? null,
        params.webhookEvents ? JSON.stringify(params.webhookEvents) : null,
        JSON.stringify(limits),
      ]
    );
    return rows[0];
  }

  async getInstanceById(id: string): Promise<InstanceRecord | null> {
    const { rows } = await this.pool.query<InstanceRecord>('SELECT * FROM instances WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  async getInstanceByTokenHash(tokenHash: string): Promise<InstanceRecord | null> {
    const { rows } = await this.pool.query<InstanceRecord>(
      'SELECT * FROM instances WHERE token_hash = $1 LIMIT 1',
      [tokenHash]
    );
    return rows[0] ?? null;
  }

  async listInstancesWithStats(): Promise<InstanceSummary[]> {
    const { rows } = await this.pool.query<InstanceSummary>(
      `SELECT i.*,
        COALESCE((
          SELECT COUNT(*)::int FROM messages m
          WHERE m.instance_id = i.id
            AND m.direction = 'OUTBOUND'
            AND m.status IN ('SENT', 'DELIVERED', 'READ')
            AND m.created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')
        ), 0) AS sent_today,
        COALESCE((
          SELECT COUNT(*)::int FROM message_queue q
          WHERE q.instance_id = i.id AND q.status IN ('PENDING', 'PROCESSING')
        ), 0) AS queue_size,
        COALESCE((
          SELECT CASE WHEN COUNT(*) = 0 THEN 0
                 ELSE SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END)::float / COUNT(*)::float
                 END
          FROM (
            SELECT status FROM messages
            WHERE instance_id = i.id AND direction = 'OUTBOUND'
            ORDER BY created_at DESC LIMIT 50
          ) recent
        ), 0) AS recent_error_rate
       FROM instances i
       ORDER BY i.created_at ASC`
    );
    return rows;
  }

  async listRecoverableInstances(): Promise<InstanceRecord[]> {
    const { rows } = await this.pool.query<InstanceRecord>(
      `SELECT * FROM instances WHERE status IN ('CONNECTED', 'RECONNECTING') ORDER BY created_at ASC`
    );
    return rows;
  }

  async updateInstanceStatus(
    id: string,
    status: InstanceStatus,
    options?: {
      phone?: string | null;
      lastError?: string | null;
      setConnectedNow?: boolean;
      clearConnectedSince?: boolean;
    }
  ): Promise<InstanceRecord | null> {
    const { rows } = await this.pool.query<InstanceRecord>(
      `UPDATE instances
       SET status = $2,
           phone = COALESCE($3, phone),
           last_error = $4,
           connected_since = CASE
             WHEN $5::boolean THEN NOW()
             WHEN $6::boolean THEN NULL
             ELSE connected_since
           END,
           first_connected_at = CASE
             WHEN $5::boolean AND first_connected_at IS NULL THEN NOW()
             ELSE first_connected_at
           END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        status,
        options?.phone ?? null,
        options?.lastError ?? null,
        Boolean(options?.setConnectedNow),
        Boolean(options?.clearConnectedSince),
      ]
    );
    return rows[0] ?? null;
  }

  async updateInstanceConfig(
    id: string,
    params: {
      name?: string;
      buttonsEnabled?: boolean;
      limits?: InstanceLimits;
    }
  ): Promise<InstanceRecord | null> {
    const { rows } = await this.pool.query<InstanceRecord>(
      `UPDATE instances
       SET name = COALESCE($2, name),
           buttons_enabled = COALESCE($3, buttons_enabled),
           limits = COALESCE($4::jsonb, limits),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        params.name ?? null,
        params.buttonsEnabled ?? null,
        params.limits ? JSON.stringify(params.limits) : null,
      ]
    );
    return rows[0] ?? null;
  }

  async updateInstanceWebhook(
    id: string,
    params: { url: string | null; secret?: string | null; events?: WebhookEventType[] | null }
  ): Promise<InstanceRecord | null> {
    const { rows } = await this.pool.query<InstanceRecord>(
      `UPDATE instances
       SET webhook_url = $2,
           webhook_secret = COALESCE($3, webhook_secret),
           webhook_events = $4::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        params.url,
        params.secret ?? null,
        params.events ? JSON.stringify(params.events) : null,
      ]
    );
    return rows[0] ?? null;
  }

  async rotateInstanceToken(id: string, newTokenHash: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE instances SET token_hash = $2, updated_at = NOW() WHERE id = $1`,
      [id, newTokenHash]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async deleteInstance(id: string): Promise<boolean> {
    return withTransaction(async (client) => {
      await client.query(`DELETE FROM wa_sessions WHERE instance_id = $1`, [id]);
      await client.query(`DELETE FROM message_queue WHERE instance_id = $1`, [id]);
      const res = await client.query(`DELETE FROM instances WHERE id = $1`, [id]);
      return (res.rowCount ?? 0) > 0;
    }, this.pool);
  }

  async clearInstanceSession(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM wa_sessions WHERE instance_id = $1`, [id]);
  }

  async getAdminMetrics(): Promise<InstanceMetrics[]> {
    const { rows } = await this.pool.query<{
      instance_id: string;
      name: string;
      status: InstanceStatus;
      sent: number;
      delivered: number;
      read: number;
      failed: number;
      queue: number;
      recent_error_rate: number;
    }>(
      `SELECT i.id AS instance_id,
              i.name,
              i.status,
              COALESCE((SELECT COUNT(*)::int FROM messages m WHERE m.instance_id = i.id AND m.direction = 'OUTBOUND' AND m.status IN ('SENT','DELIVERED','READ')), 0) AS sent,
              COALESCE((SELECT COUNT(*)::int FROM messages m WHERE m.instance_id = i.id AND m.direction = 'OUTBOUND' AND m.status IN ('DELIVERED','READ')), 0) AS delivered,
              COALESCE((SELECT COUNT(*)::int FROM messages m WHERE m.instance_id = i.id AND m.direction = 'OUTBOUND' AND m.status = 'READ'), 0) AS read,
              COALESCE((SELECT COUNT(*)::int FROM messages m WHERE m.instance_id = i.id AND m.direction = 'OUTBOUND' AND m.status = 'FAILED'), 0) AS failed,
              COALESCE((SELECT COUNT(*)::int FROM message_queue q WHERE q.instance_id = i.id AND q.status IN ('PENDING','PROCESSING')), 0) AS queue,
              COALESCE((
                SELECT CASE WHEN COUNT(*) = 0 THEN 0
                       ELSE SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END)::float / COUNT(*)::float
                       END
                FROM (
                  SELECT status FROM messages
                  WHERE instance_id = i.id AND direction = 'OUTBOUND'
                  ORDER BY created_at DESC LIMIT 50
                ) recent
              ), 0) AS recent_error_rate
       FROM instances i
       ORDER BY i.created_at ASC`
    );

    return rows.map((r) => ({
      instanceId: r.instance_id,
      name: r.name,
      status: r.status,
      sent: r.sent,
      delivered: r.delivered,
      read: r.read,
      failed: r.failed,
      queue: r.queue,
      recentErrorRate: Number(r.recent_error_rate),
    }));
  }

  // ---------------- Queue ----------------

  async enqueueMessage(params: {
    id: string;
    instanceId: string;
    phone: string;
    type: QueueMessageType;
    payload: Record<string, unknown>;
    clientRef?: string | null;
    delaySeconds?: number;
  }): Promise<QueuedJobRecord> {
    const delayMs = params.delaySeconds ? params.delaySeconds * 1000 : 0;
    const scheduledFor = new Date(Date.now() + delayMs);
    const { rows } = await this.pool.query<QueuedJobRecord>(
      `INSERT INTO message_queue (id, instance_id, phone, type, payload, client_ref, scheduled_for)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       RETURNING *`,
      [
        params.id,
        params.instanceId,
        params.phone,
        params.type,
        JSON.stringify(params.payload),
        params.clientRef ?? null,
        scheduledFor,
      ]
    );
    return rows[0];
  }

  async peekNextJobPhone(instanceId: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ phone: string }>(
      `SELECT phone FROM message_queue
       WHERE instance_id = $1 AND status = 'PENDING' AND scheduled_for <= NOW()
       ORDER BY scheduled_for ASC, created_at ASC
       LIMIT 1`,
      [instanceId]
    );
    return rows[0]?.phone ?? null;
  }

  async popNextJob(instanceId: string): Promise<QueuedJobRecord | null> {
    const { rows } = await this.pool.query<QueuedJobRecord>(
      `WITH next_job AS (
         SELECT id FROM message_queue
         WHERE instance_id = $1
           AND status = 'PENDING'
           AND scheduled_for <= NOW()
         ORDER BY scheduled_for ASC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE message_queue q
       SET status = 'PROCESSING',
           attempts = q.attempts + 1
       FROM next_job
       WHERE q.id = next_job.id
       RETURNING q.*`,
      [instanceId]
    );
    return rows[0] ?? null;
  }

  async markJobSent(jobId: string): Promise<void> {
    await this.pool.query(
      `UPDATE message_queue SET status = 'SENT', processed_at = NOW() WHERE id = $1`,
      [jobId]
    );
  }

  async markJobFailed(jobId: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE message_queue SET status = 'FAILED', error_message = $2, processed_at = NOW() WHERE id = $1`,
      [jobId, errorMessage]
    );
  }

  async getQueueJobStatus(jobId: string): Promise<{ status: string; error_message: string | null } | null> {
    const { rows } = await this.pool.query<{ status: string; error_message: string | null }>(
      `SELECT status, error_message FROM message_queue WHERE id = $1`,
      [jobId]
    );
    return rows[0] ?? null;
  }

  async listPendingQueue(instanceId: string, limit = 100): Promise<QueuedJobRecord[]> {
    const { rows } = await this.pool.query<QueuedJobRecord>(
      `SELECT * FROM message_queue
       WHERE instance_id = $1 AND status IN ('PENDING', 'PROCESSING')
       ORDER BY scheduled_for ASC, created_at ASC
       LIMIT $2`,
      [instanceId, limit]
    );
    return rows;
  }

  async countPendingQueue(instanceId: string): Promise<number> {
    const { rows } = await this.pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM message_queue
       WHERE instance_id = $1 AND status IN ('PENDING', 'PROCESSING')`,
      [instanceId]
    );
    return rows[0]?.count ?? 0;
  }

  async clearPendingQueue(instanceId: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE message_queue SET status = 'CANCELLED', processed_at = NOW()
       WHERE instance_id = $1 AND status = 'PENDING'`,
      [instanceId]
    );
    return res.rowCount ?? 0;
  }

  async resetStaleProcessing(): Promise<void> {
    await this.pool.query(
      `UPDATE message_queue SET status = 'PENDING' WHERE status = 'PROCESSING'`
    );
    await this.pool.query(
      `UPDATE webhook_deliveries SET status = 'PENDING' WHERE status = 'PROCESSING'`
    );
  }

  // ---------------- Messages & Anti-ban Stats ----------------

  async recordOutboundMessage(params: {
    id?: string;
    instanceId: string;
    queueId: string;
    waMessageId?: string | null;
    phone: string;
    chatId: string;
    type: string;
    status: 'SENT' | 'FAILED';
    errorMessage?: string | null;
    clientRef?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO messages (id, instance_id, queue_id, wa_message_id, phone, chat_id, direction, type, status, error_message, client_ref)
       VALUES ($1, $2, $3, $4, $5, $6, 'OUTBOUND', $7, $8, $9, $10)`,
      [
        params.id ?? crypto.randomUUID(),
        params.instanceId,
        params.queueId,
        params.waMessageId ?? null,
        params.phone,
        params.chatId,
        params.type,
        params.status,
        params.errorMessage ?? null,
        params.clientRef ?? null,
      ]
    );
  }

  async recordInboundMessage(params: {
    id?: string;
    instanceId: string;
    waMessageId: string;
    phone: string;
    chatId: string;
    type: string;
    mediaId?: string | null;
    mediaPath?: string | null;
    mediaStorage?: 'local' | 's3';
    mediaMime?: string | null;
    mediaFilename?: string | null;
    mediaSize?: number | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO messages (id, instance_id, wa_message_id, phone, chat_id, direction, type, status, media_id, media_path, media_storage, media_mime, media_filename, media_size)
       VALUES ($1, $2, $3, $4, $5, 'INBOUND', $6, 'RECEIVED', $7, $8, $9, $10, $11, $12)`,
      [
        params.id ?? crypto.randomUUID(),
        params.instanceId,
        params.waMessageId,
        params.phone,
        params.chatId,
        params.type,
        params.mediaId ?? null,
        params.mediaPath ?? null,
        params.mediaStorage ?? 'local',
        params.mediaMime ?? null,
        params.mediaFilename ?? null,
        params.mediaSize ?? null,
      ]
    );
  }

  async updateMessageStatusByWaId(
    instanceId: string,
    waMessageId: string,
    status: 'DELIVERED' | 'READ' | 'FAILED',
    errorMessage?: string | null
  ): Promise<{ phone: string; chat_id: string } | null> {
    const { rows } = await this.pool.query<{ phone: string; chat_id: string; queue_id: string | null }>(
      `UPDATE messages
       SET status = CASE
             WHEN status = 'READ' AND $3 = 'DELIVERED' THEN status
             ELSE $3
           END,
           error_message = COALESCE($4, error_message),
           updated_at = NOW()
       WHERE instance_id = $1 AND wa_message_id = $2
       RETURNING phone, chat_id, queue_id`,
      [instanceId, waMessageId, status, errorMessage ?? null]
    );
    const row = rows[0];
    if (!row) return null;

    if (row.queue_id) {
      await this.pool.query(
        `UPDATE campaign_recipients
         SET status = CASE
               WHEN status = 'READ' AND $2::varchar = 'DELIVERED' THEN status
               ELSE $2::varchar
             END,
             delivered_at = CASE
               WHEN $2::varchar IN ('DELIVERED', 'READ') THEN COALESCE(delivered_at, NOW())
               ELSE delivered_at
             END,
             read_at = CASE
               WHEN $2::varchar = 'READ' THEN COALESCE(read_at, NOW())
               ELSE read_at
             END,
             error_message = COALESCE($3, error_message)
         WHERE queue_id = $1`,
        [row.queue_id, status, errorMessage ?? null]
      );
    }

    return { phone: row.phone, chat_id: row.chat_id };
  }

  async getRecentSendStats(instanceId: string, windowSize = 50): Promise<{ total: number; failed: number }> {
    const { rows } = await this.pool.query<{ total: number; failed: number }>(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0)::int AS failed
       FROM (
         SELECT status FROM messages
         WHERE instance_id = $1 AND direction = 'OUTBOUND'
         ORDER BY created_at DESC
         LIMIT $2
       ) sub`,
      [instanceId, windowSize]
    );
    return rows[0] ?? { total: 0, failed: 0 };
  }

  async countOutboundSince(instanceId: string, since: Date): Promise<number> {
    const { rows } = await this.pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM messages
       WHERE instance_id = $1
         AND direction = 'OUTBOUND'
         AND status IN ('SENT', 'DELIVERED', 'READ')
         AND created_at >= $2`,
      [instanceId, since]
    );
    return rows[0]?.count ?? 0;
  }

  async isNewChatForPhone(instanceId: string, phone: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM messages
         WHERE instance_id = $1 AND phone = $2
       ) AS exists`,
      [instanceId, phone]
    );
    return !rows[0]?.exists;
  }

  async countNewChatsToday(instanceId: string): Promise<number> {
    const { rows } = await this.pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM (
         SELECT DISTINCT ON (phone) phone, direction, created_at
         FROM messages
         WHERE instance_id = $1
           AND (direction = 'INBOUND' OR status IN ('SENT', 'DELIVERED', 'READ'))
         ORDER BY phone, created_at ASC
       ) first_msgs
       WHERE first_msgs.direction = 'OUTBOUND'
         AND first_msgs.created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')`,
      [instanceId]
    );
    return rows[0]?.count ?? 0;
  }

  async recordUploadedMedia(params: {
    id: string;
    instanceId: string;
    mediaPath: string;
    mediaStorage: 'local' | 's3';
    mediaMime: string;
    mediaFilename: string;
    mediaSize: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO media_files (id, instance_id, media_path, media_storage, media_mime, media_filename, media_size)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        params.id,
        params.instanceId,
        params.mediaPath,
        params.mediaStorage,
        params.mediaMime,
        params.mediaFilename,
        params.mediaSize,
      ]
    );
  }

  async getMediaPathById(mediaId: string): Promise<{
    media_path: string;
    media_storage: string;
    media_mime: string | null;
    media_filename: string | null;
  } | null> {
    const { rows } = await this.pool.query<{
      media_path: string;
      media_storage: string;
      media_mime: string | null;
      media_filename: string | null;
    }>(
      `SELECT media_path, media_storage, media_mime, media_filename
       FROM messages
       WHERE media_id = $1 AND media_path IS NOT NULL
       UNION ALL
       SELECT media_path, media_storage, media_mime, media_filename
       FROM media_files
       WHERE id = $1
       LIMIT 1`,
      [mediaId]
    );
    return rows[0] ?? null;
  }

  async deleteContactData(
    instanceId: string,
    phone: string
  ): Promise<{ deletedMessages: number; mediaItems: Array<{ media_path: string; media_storage: string }> }> {
    return withTransaction(async (client) => {
      const mediaRows = await client.query<{ media_path: string; media_storage: string }>(
        `SELECT media_path, media_storage FROM messages WHERE instance_id = $1 AND phone = $2 AND media_path IS NOT NULL`,
        [instanceId, phone]
      );
      const delMsg = await client.query(
        `DELETE FROM messages WHERE instance_id = $1 AND phone = $2`,
        [instanceId, phone]
      );
      await client.query(`DELETE FROM message_queue WHERE instance_id = $1 AND phone = $2`, [instanceId, phone]);
      await client.query(`DELETE FROM opt_outs WHERE instance_id = $1 AND phone = $2`, [instanceId, phone]);
      await client.query(`DELETE FROM fallback_menus WHERE instance_id = $1 AND phone = $2`, [instanceId, phone]);
      return {
        deletedMessages: delMsg.rowCount ?? 0,
        mediaItems: mediaRows.rows,
      };
    }, this.pool);
  }

  // ---------------- Webhooks Outbox ----------------

  async enqueueWebhook(params: {
    id: string;
    instanceId: string;
    conversationKey: string;
    event: WebhookEventType;
    url: string;
    payload: Record<string, unknown>;
  }): Promise<WebhookDeliveryRecord> {
    const { rows } = await this.pool.query<WebhookDeliveryRecord>(
      `INSERT INTO webhook_deliveries (id, instance_id, conversation_key, event, url, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING *`,
      [params.id, params.instanceId, params.conversationKey, params.event, params.url, JSON.stringify(params.payload)]
    );
    return rows[0];
  }

  /**
   * Seleciona entregas prontas respeitando a ordem estrita por (instance_id, conversation_key):
   * só libera um item se não houver outro anterior PENDING/PROCESSING na mesma conversa.
   */
  async claimDueWebhooks(limit = 20): Promise<WebhookDeliveryRecord[]> {
    const { rows } = await this.pool.query<WebhookDeliveryRecord>(
      `WITH eligible AS (
         SELECT w.id
         FROM webhook_deliveries w
         WHERE w.status = 'PENDING'
           AND w.next_retry_at <= NOW()
           AND NOT EXISTS (
             SELECT 1 FROM webhook_deliveries prev
             WHERE prev.instance_id = w.instance_id
               AND prev.conversation_key = w.conversation_key
               AND prev.status IN ('PENDING', 'PROCESSING')
               AND (prev.created_at < w.created_at OR (prev.created_at = w.created_at AND prev.id < w.id))
           )
         ORDER BY w.created_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_deliveries d
       SET status = 'PROCESSING',
           attempts = d.attempts + 1
       FROM eligible
       WHERE d.id = eligible.id
       RETURNING d.*`,
      [limit]
    );
    return rows;
  }

  async markWebhookDelivered(id: string, statusCode: number): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_deliveries
       SET status = 'DELIVERED', last_status_code = $2, last_error = NULL, delivered_at = NOW()
       WHERE id = $1`,
      [id, statusCode]
    );
  }

  async scheduleWebhookRetry(
    id: string,
    nextRetryAt: Date,
    statusCode: number | null,
    errorMessage: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_deliveries
       SET status = 'PENDING', next_retry_at = $2, last_status_code = $3, last_error = $4
       WHERE id = $1`,
      [id, nextRetryAt, statusCode, errorMessage]
    );
  }

  async markWebhookFailed(id: string, statusCode: number | null, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_deliveries
       SET status = 'FAILED', last_status_code = $2, last_error = $3
       WHERE id = $1`,
      [id, statusCode, errorMessage]
    );
  }

  async listFailedWebhooks(instanceId?: string, limit = 100): Promise<WebhookDeliveryRecord[]> {
    if (instanceId) {
      const { rows } = await this.pool.query<WebhookDeliveryRecord>(
        `SELECT * FROM webhook_deliveries
         WHERE status = 'FAILED' AND instance_id = $1
         ORDER BY created_at DESC LIMIT $2`,
        [instanceId, limit]
      );
      return rows;
    }
    const { rows } = await this.pool.query<WebhookDeliveryRecord>(
      `SELECT * FROM webhook_deliveries
       WHERE status = 'FAILED'
       ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return rows;
  }

  async retryFailedWebhook(deliveryId: string): Promise<WebhookDeliveryRecord | null> {
    const { rows } = await this.pool.query<WebhookDeliveryRecord>(
      `UPDATE webhook_deliveries
       SET status = 'PENDING', attempts = 0, next_retry_at = NOW(), last_error = NULL
       WHERE id = $1 AND status = 'FAILED'
       RETURNING *`,
      [deliveryId]
    );
    return rows[0] ?? null;
  }

  // ---------------- Retention ----------------

  async cleanupExpiredData(
    retentionDays: number
  ): Promise<{ deletedMessages: number; mediaItems: Array<{ media_path: string; media_storage: string }> }> {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
    return withTransaction(async (client) => {
      const mediaRows = await client.query<{ media_path: string; media_storage: string }>(
        `SELECT media_path, media_storage FROM messages WHERE created_at < $1 AND media_path IS NOT NULL`,
        [cutoff]
      );
      const delMsg = await client.query(`DELETE FROM messages WHERE created_at < $1`, [cutoff]);
      await client.query(`DELETE FROM message_queue WHERE created_at < $1 AND status IN ('SENT','FAILED','CANCELLED')`, [
        cutoff,
      ]);
      await client.query(`DELETE FROM webhook_deliveries WHERE created_at < $1 AND status = 'DELIVERED'`, [cutoff]);
      await client.query(`DELETE FROM fallback_menus WHERE expires_at < NOW()`);
      return {
        deletedMessages: delMsg.rowCount ?? 0,
        mediaItems: mediaRows.rows,
      };
    }, this.pool);
  }

  // ---------------- Opt-outs (UC-16) ----------------

  async addOptOut(instanceId: string, phone: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO opt_outs (instance_id, phone, opted_out_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (instance_id, phone)
       DO UPDATE SET opted_out_at = NOW()`,
      [instanceId, phone]
    );
  }

  async isOptedOut(instanceId: string, phone: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM opt_outs WHERE instance_id = $1 AND phone = $2) AS exists`,
      [instanceId, phone]
    );
    return Boolean(rows[0]?.exists);
  }

  async hasInboundInLast24h(instanceId: string, phone: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM messages m
         LEFT JOIN opt_outs o ON o.instance_id = m.instance_id AND o.phone = m.phone
         WHERE m.instance_id = $1
           AND m.phone = $2
           AND m.direction = 'INBOUND'
           AND m.created_at >= NOW() - INTERVAL '24 hours'
           AND (o.opted_out_at IS NULL OR m.created_at > o.opted_out_at)
       ) AS exists`,
      [instanceId, phone]
    );
    return Boolean(rows[0]?.exists);
  }

  // ---------------- Fallback Menus (D4 / UC-12 / UC-15) ----------------

  async saveFallbackMenu(
    instanceId: string,
    phone: string,
    optionsMap: Record<string, FallbackMenuOption>,
    ttlHours = 24
  ): Promise<void> {
    const expiresAt = new Date(Date.now() + ttlHours * 3_600_000);
    await this.pool.query(
      `INSERT INTO fallback_menus (id, instance_id, phone, options_map, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [crypto.randomUUID(), instanceId, phone, JSON.stringify(optionsMap), expiresAt]
    );
  }

  async getLatestFallbackMenu(instanceId: string, phone: string): Promise<FallbackMenuRecord | null> {
    const { rows } = await this.pool.query<FallbackMenuRecord>(
      `SELECT * FROM fallback_menus
       WHERE instance_id = $1 AND phone = $2 AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [instanceId, phone]
    );
    return rows[0] ?? null;
  }

  async deleteFallbackMenu(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM fallback_menus WHERE id = $1`, [id]);
  }

  // ---------------- Daily Test Robot (§12) ----------------

  async recordDailyTestRun(params: {
    instanceId: string;
    targetPhone: string;
    uc03Ok: boolean;
    uc11Ok: boolean;
    uc12Ok: boolean;
    uc14Ok: boolean;
    uc15Ok: boolean;
    buttonsFailed: boolean;
    alertSent: boolean;
    details: Record<string, unknown>;
  }): Promise<DailyTestRunRecord> {
    const { rows } = await this.pool.query<DailyTestRunRecord>(
      `INSERT INTO daily_test_runs
         (id, run_date, instance_id, target_phone, uc03_ok, uc11_ok, uc12_ok, uc14_ok, uc15_ok, buttons_failed, alert_sent, details)
       VALUES ($1, CURRENT_DATE, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
       RETURNING *`,
      [
        crypto.randomUUID(),
        params.instanceId,
        params.targetPhone,
        params.uc03Ok,
        params.uc11Ok,
        params.uc12Ok,
        params.uc14Ok,
        params.uc15Ok,
        params.buttonsFailed,
        params.alertSent,
        JSON.stringify(params.details),
      ]
    );
    return rows[0];
  }

  async listDailyTestRuns(limit = 30): Promise<DailyTestRunRecord[]> {
    const { rows } = await this.pool.query<DailyTestRunRecord>(
      `SELECT * FROM daily_test_runs ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return rows;
  }

  async getRecentDailyTestRuns(limit = 2): Promise<DailyTestRunRecord[]> {
    return this.listDailyTestRuns(limit);
  }

  // ---------------- Multi-Worker Locks & RPC (Fase 4) ----------------

  async claimInstanceLock(instanceId: string, workerId: string, ttlSeconds: number): Promise<boolean> {
    const { rows } = await this.pool.query<{ id: string }>(
      `UPDATE instances
       SET worker_id = $2,
           worker_lock_until = NOW() + ($3 || ' seconds')::interval,
           updated_at = NOW()
       WHERE id = $1
         AND (worker_id IS NULL OR worker_id = $2 OR worker_lock_until IS NULL OR worker_lock_until < NOW())
       RETURNING id`,
      [instanceId, workerId, ttlSeconds]
    );
    return rows.length > 0;
  }

  async renewWorkerLocks(workerId: string, ttlSeconds: number): Promise<void> {
    await this.pool.query(
      `UPDATE instances
       SET worker_lock_until = NOW() + ($2 || ' seconds')::interval
       WHERE worker_id = $1`,
      [workerId, ttlSeconds]
    );
  }

  async releaseWorkerLocks(workerId: string): Promise<void> {
    await this.pool.query(
      `UPDATE instances
       SET worker_id = NULL, worker_lock_until = NULL
       WHERE worker_id = $1`,
      [workerId]
    );
  }

  async listClaimableRecoverableInstances(workerId: string): Promise<InstanceRecord[]> {
    const { rows } = await this.pool.query<InstanceRecord>(
      `SELECT * FROM instances
       WHERE status IN ('CONNECTED', 'RECONNECTING')
         AND (worker_id IS NULL OR worker_id = $1 OR worker_lock_until IS NULL OR worker_lock_until < NOW())
       ORDER BY created_at ASC`,
      [workerId]
    );
    return rows;
  }

  async enqueueWorkerCommand(
    targetWorkerId: string,
    instanceId: string,
    command: string,
    payload: Record<string, unknown> = {}
  ): Promise<WorkerCommandRecord> {
    const { rows } = await this.pool.query<WorkerCommandRecord>(
      `INSERT INTO worker_commands (id, target_worker_id, instance_id, command, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING *`,
      [crypto.randomUUID(), targetWorkerId, instanceId, command, JSON.stringify(payload)]
    );
    return rows[0];
  }

  async claimPendingWorkerCommands(workerId: string): Promise<WorkerCommandRecord[]> {
    const { rows } = await this.pool.query<WorkerCommandRecord>(
      `SELECT * FROM worker_commands
       WHERE target_worker_id = $1 AND status = 'PENDING'
       ORDER BY created_at ASC
       LIMIT 20`,
      [workerId]
    );
    return rows;
  }

  async completeWorkerCommand(id: string, result: Record<string, unknown>): Promise<void> {
    await this.pool.query(
      `UPDATE worker_commands
       SET status = 'DONE', result = $2::jsonb, completed_at = NOW()
       WHERE id = $1`,
      [id, JSON.stringify(result)]
    );
  }

  async failWorkerCommand(id: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE worker_commands
       SET status = 'ERROR', error_message = $2, completed_at = NOW()
       WHERE id = $1`,
      [id, errorMessage]
    );
  }

  async getWorkerCommand(id: string): Promise<WorkerCommandRecord | null> {
    const { rows } = await this.pool.query<WorkerCommandRecord>(
      `SELECT * FROM worker_commands WHERE id = $1`,
      [id]
    );
    return rows[0] ?? null;
  }

  // ---------------- Campanhas em Massa ----------------

  async createCampaign(params: {
    id: string;
    instanceId: string;
    name: string;
    status: CampaignStatus;
    messageType: CampaignMessageType;
    templateText: string;
    mediaUrl?: string | null;
    mediaMime?: string | null;
    mediaFilename?: string | null;
    buttons?: CampaignButton[];
    minDelaySec: number;
    maxDelaySec: number;
    scheduledAt?: Date | null;
    windowStart?: string | null;
    windowEnd?: string | null;
    timezone?: string;
    respectOptOut: boolean;
    recipients: Array<{ phone: string; name?: string | null; variables?: Record<string, string> }>;
  }): Promise<CampaignWithStats> {
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO campaigns (
          id, instance_id, name, status, message_type, template_text,
          media_url, media_mime, media_filename, buttons, min_delay_sec, max_delay_sec,
          scheduled_at, window_start, window_end, timezone, respect_opt_out,
          started_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10::jsonb, $11, $12,
          $13, $14, $15, $16, $17,
          $18
        )`,
        [
          params.id,
          params.instanceId,
          params.name,
          params.status,
          params.messageType,
          params.templateText,
          params.mediaUrl ?? null,
          params.mediaMime ?? null,
          params.mediaFilename ?? null,
          JSON.stringify(params.buttons ?? []),
          params.minDelaySec,
          params.maxDelaySec,
          params.scheduledAt ?? null,
          params.windowStart ?? null,
          params.windowEnd ?? null,
          params.timezone ?? 'America/Sao_Paulo',
          params.respectOptOut,
          params.status === 'RUNNING' ? new Date() : null,
        ]
      );

      for (const rec of params.recipients) {
        await client.query(
          `INSERT INTO campaign_recipients (id, campaign_id, phone, name, variables)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [
            crypto.randomUUID(),
            params.id,
            rec.phone,
            rec.name ?? null,
            JSON.stringify(rec.variables ?? {}),
          ]
        );
      }
    });

    const created = await this.getCampaignById(params.id);
    if (!created) throw new Error('CAMPAIGN_CREATE_FAILED');
    return created;
  }

  private mapCampaignRow(
    row: CampaignRecord & {
      instance_name: string | null;
      instance_status: InstanceStatus | null;
      instance_first_connected_at: Date | null;
      instance_last_error: string | null;
      total_count: string;
      pending_count: string;
      queued_count: string;
      sent_count: string;
      delivered_count: string;
      read_count: string;
      failed_count: string;
      skipped_optout_count: string;
      cancelled_count: string;
    }
  ): CampaignWithStats {
    const counts: CampaignCounts = {
      total: Number(row.total_count ?? 0),
      pending: Number(row.pending_count ?? 0),
      queued: Number(row.queued_count ?? 0),
      sent: Number(row.sent_count ?? 0),
      delivered: Number(row.delivered_count ?? 0),
      read: Number(row.read_count ?? 0),
      failed: Number(row.failed_count ?? 0),
      skippedOptout: Number(row.skipped_optout_count ?? 0),
      cancelled: Number(row.cancelled_count ?? 0),
    };
    return {
      id: row.id,
      instance_id: row.instance_id,
      name: row.name,
      status: row.status,
      message_type: row.message_type,
      template_text: row.template_text,
      media_url: row.media_url,
      media_mime: row.media_mime,
      media_filename: row.media_filename,
      buttons: Array.isArray(row.buttons) ? row.buttons : [],
      min_delay_sec: row.min_delay_sec,
      max_delay_sec: row.max_delay_sec,
      scheduled_at: row.scheduled_at,
      window_start: row.window_start,
      window_end: row.window_end,
      timezone: row.timezone,
      respect_opt_out: row.respect_opt_out,
      next_dispatch_at: row.next_dispatch_at,
      last_error: row.last_error,
      started_at: row.started_at,
      completed_at: row.completed_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      instance_name: row.instance_name,
      instance_status: row.instance_status,
      instance_first_connected_at: row.instance_first_connected_at,
      instance_last_error: row.instance_last_error,
      counts,
    };
  }

  private readonly campaignStatsSelect = `
    SELECT
      c.*,
      i.name AS instance_name,
      i.status AS instance_status,
      i.first_connected_at AS instance_first_connected_at,
      i.last_error AS instance_last_error,
      COUNT(r.id)::text AS total_count,
      COUNT(r.id) FILTER (WHERE r.status = 'PENDING')::text AS pending_count,
      COUNT(r.id) FILTER (WHERE r.status = 'QUEUED')::text AS queued_count,
      COUNT(r.id) FILTER (WHERE r.status IN ('SENT', 'DELIVERED', 'READ'))::text AS sent_count,
      COUNT(r.id) FILTER (WHERE r.status IN ('DELIVERED', 'READ'))::text AS delivered_count,
      COUNT(r.id) FILTER (WHERE r.status = 'READ')::text AS read_count,
      COUNT(r.id) FILTER (WHERE r.status = 'FAILED')::text AS failed_count,
      COUNT(r.id) FILTER (WHERE r.status = 'SKIPPED_OPTOUT')::text AS skipped_optout_count,
      COUNT(r.id) FILTER (WHERE r.status = 'CANCELLED')::text AS cancelled_count
    FROM campaigns c
    LEFT JOIN instances i ON i.id = c.instance_id
    LEFT JOIN campaign_recipients r ON r.campaign_id = c.id
  `;

  async listCampaigns(): Promise<CampaignWithStats[]> {
    const { rows } = await this.pool.query(
      `${this.campaignStatsSelect}
       GROUP BY c.id, i.name, i.status, i.first_connected_at, i.last_error
       ORDER BY c.created_at DESC
       LIMIT 100`
    );
    return rows.map((r) => this.mapCampaignRow(r));
  }

  async getCampaignById(id: string): Promise<CampaignWithStats | null> {
    const { rows } = await this.pool.query(
      `${this.campaignStatsSelect}
       WHERE c.id = $1
       GROUP BY c.id, i.name, i.status, i.first_connected_at, i.last_error`,
      [id]
    );
    return rows[0] ? this.mapCampaignRow(rows[0]) : null;
  }

  async listCampaignRecipients(
    campaignId: string,
    opts?: { status?: CampaignRecipientStatus; limit?: number; offset?: number }
  ): Promise<CampaignRecipientRecord[]> {
    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 5000);
    const offset = Math.max(opts?.offset ?? 0, 0);
    if (opts?.status) {
      const { rows } = await this.pool.query<CampaignRecipientRecord>(
        `SELECT * FROM campaign_recipients
         WHERE campaign_id = $1 AND status = $2
         ORDER BY created_at ASC
         LIMIT $3 OFFSET $4`,
        [campaignId, opts.status, limit, offset]
      );
      return rows;
    }
    const { rows } = await this.pool.query<CampaignRecipientRecord>(
      `SELECT * FROM campaign_recipients
       WHERE campaign_id = $1
       ORDER BY created_at ASC
       LIMIT $2 OFFSET $3`,
      [campaignId, limit, offset]
    );
    return rows;
  }

  async updateCampaignStatus(id: string, status: CampaignStatus, lastError: string | null = null): Promise<void> {
    await this.pool.query(
      `UPDATE campaigns
       SET status = $2::varchar,
           last_error = $3,
           started_at = CASE WHEN $2::varchar = 'RUNNING' AND started_at IS NULL THEN NOW() ELSE started_at END,
           completed_at = CASE WHEN $2::varchar IN ('COMPLETED', 'CANCELLED') THEN NOW() ELSE completed_at END,
           next_dispatch_at = CASE WHEN $2::varchar = 'RUNNING' THEN NOW() ELSE next_dispatch_at END,
           updated_at = NOW()
       WHERE id = $1`,
      [id, status, lastError]
    );
  }

  async cancelCampaign(id: string): Promise<void> {
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE campaigns
         SET status = 'CANCELLED', completed_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [id]
      );
      await client.query(
        `UPDATE message_queue mq
         SET status = 'CANCELLED', error_message = 'Campanha cancelada', processed_at = NOW()
         FROM campaign_recipients cr
         WHERE cr.campaign_id = $1 AND cr.queue_id = mq.id AND mq.status = 'PENDING'`,
        [id]
      );
      await client.query(
        `UPDATE campaign_recipients
         SET status = 'CANCELLED', error_message = 'Campanha cancelada'
         WHERE campaign_id = $1 AND status IN ('PENDING', 'QUEUED')
           AND (queue_id IS NULL OR EXISTS (
             SELECT 1 FROM message_queue mq WHERE mq.id = campaign_recipients.queue_id AND mq.status = 'CANCELLED'
           ))`,
        [id]
      );
    });
  }

  async deleteCampaign(id: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM campaigns WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async promoteDueScheduledCampaigns(): Promise<number> {
    const res = await this.pool.query(
      `UPDATE campaigns
       SET status = 'RUNNING',
           started_at = COALESCE(started_at, NOW()),
           next_dispatch_at = NOW(),
           updated_at = NOW()
       WHERE status = 'SCHEDULED' AND (scheduled_at IS NULL OR scheduled_at <= NOW())`
    );
    return res.rowCount ?? 0;
  }

  async syncCampaignRecipientsFromQueue(): Promise<void> {
    await this.pool.query(
      `UPDATE campaign_recipients cr
       SET status = mq.status,
           error_message = mq.error_message,
           sent_at = CASE WHEN mq.status = 'SENT' THEN COALESCE(mq.processed_at, NOW()) ELSE cr.sent_at END
       FROM message_queue mq
       WHERE cr.queue_id = mq.id
         AND cr.status = 'QUEUED'
         AND mq.status IN ('SENT', 'FAILED', 'CANCELLED')`
    );

    await this.pool.query(
      `UPDATE campaign_recipients cr
       SET status = CASE
             WHEN cr.status = 'READ' AND m.status = 'DELIVERED' THEN cr.status
             ELSE m.status
           END,
           delivered_at = CASE
             WHEN m.status IN ('DELIVERED', 'READ') THEN COALESCE(cr.delivered_at, m.updated_at, NOW())
             ELSE cr.delivered_at
           END,
           read_at = CASE
             WHEN m.status = 'READ' THEN COALESCE(cr.read_at, m.updated_at, NOW())
             ELSE cr.read_at
           END,
           error_message = COALESCE(m.error_message, cr.error_message)
       FROM messages m
       WHERE cr.queue_id = m.queue_id
         AND cr.status IN ('QUEUED', 'SENT', 'DELIVERED')
         AND m.status IN ('DELIVERED', 'READ', 'FAILED')
         AND m.status <> cr.status`
    );

    await this.pool.query(
      `UPDATE campaigns c
       SET status = 'COMPLETED',
           completed_at = COALESCE(c.completed_at, NOW()),
           updated_at = NOW()
       WHERE c.status = 'RUNNING'
         AND NOT EXISTS (
           SELECT 1 FROM campaign_recipients r
           WHERE r.campaign_id = c.id AND r.status IN ('PENDING', 'QUEUED')
         )`
    );
  }

  async listRunnableCampaigns(): Promise<CampaignRecord[]> {
    const { rows } = await this.pool.query<CampaignRecord>(
      `SELECT * FROM campaigns
       WHERE status = 'RUNNING' AND next_dispatch_at <= NOW()
       ORDER BY next_dispatch_at ASC`
    );
    return rows;
  }

  async popNextPendingCampaignRecipient(campaignId: string): Promise<CampaignRecipientRecord | null> {
    const { rows } = await this.pool.query<CampaignRecipientRecord>(
      `SELECT * FROM campaign_recipients
       WHERE campaign_id = $1 AND status = 'PENDING'
       ORDER BY created_at ASC
       LIMIT 1`,
      [campaignId]
    );
    return rows[0] ?? null;
  }

  async markCampaignRecipientSkippedOptOut(recipientId: string): Promise<void> {
    await this.pool.query(
      `UPDATE campaign_recipients
       SET status = 'SKIPPED_OPTOUT', error_message = 'Contato em opt-out (SAIR/PARAR)'
       WHERE id = $1`,
      [recipientId]
    );
  }

  async markCampaignRecipientQueued(recipientId: string, queueId: string, renderedText: string): Promise<void> {
    await this.pool.query(
      `UPDATE campaign_recipients
       SET status = 'QUEUED', queue_id = $2, rendered_text = $3
       WHERE id = $1`,
      [recipientId, queueId, renderedText]
    );
  }

  async setCampaignNextDispatch(campaignId: string, nextDispatchAt: Date, lastError: string | null = null): Promise<void> {
    await this.pool.query(
      `UPDATE campaigns
       SET next_dispatch_at = $2, last_error = $3, updated_at = NOW()
       WHERE id = $1`,
      [campaignId, nextDispatchAt, lastError]
    );
  }
}
