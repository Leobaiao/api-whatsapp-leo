import crypto from 'node:crypto';
import { signHmacSha256 } from '../db/crypto.js';
import { GatewayRepository } from '../db/repositories.js';
import { logger } from '../utils/logger.js';
import type { WebhookDeliveryRecord, WebhookEventType } from '../types/domain.js';

export const WEBHOOK_RETRY_DELAYS_MS = [10_000, 60_000, 300_000, 1_800_000, 7_200_000];

export type FetchLike = typeof fetch;

export class WebhookDispatcher {
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    private readonly repo: GatewayRepository,
    private readonly fetchFn: FetchLike = fetch
  ) {}

  async emit(
    instanceId: string,
    event: WebhookEventType,
    conversationKey: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const instance = await this.repo.getInstanceById(instanceId);
    if (!instance?.webhook_url) return;

    if (
      Array.isArray(instance.webhook_events) &&
      instance.webhook_events.length > 0 &&
      !instance.webhook_events.includes(event)
    ) {
      return;
    }

    await this.repo.enqueueWebhook({
      id: crypto.randomUUID(),
      instanceId,
      conversationKey,
      event,
      url: instance.webhook_url,
      payload,
    });

    this.wake();
  }

  start(intervalMs = 1000): void {
    if (this.running) return;
    this.running = true;
    this.pollTimer = setInterval(() => {
      void this.processDue();
    }, intervalMs);
    this.pollTimer.unref();
    void this.processDue();
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  wake(): void {
    if (!this.running) return;
    setImmediate(() => {
      void this.processDue();
    });
  }

  async processDue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.running) {
        const due = await this.repo.claimDueWebhooks(20);
        if (due.length === 0) break;
        await Promise.all(due.map((delivery) => this.deliverOne(delivery)));
      }
    } catch (err) {
      logger.error({ err }, 'Erro ao processar fila de webhooks');
    } finally {
      this.processing = false;
    }
  }

  async deliverOne(delivery: WebhookDeliveryRecord): Promise<void> {
    const instance = await this.repo.getInstanceById(delivery.instance_id);
    const secret = instance?.webhook_secret ?? '';
    const isAltApi = instance?.api_mode === 'altapi';

    const body = isAltApi
      ? JSON.stringify({
          event: delivery.event,
          instanceId: delivery.instance_id,
          timestamp: delivery.created_at instanceof Date ? delivery.created_at.getTime() : Date.now(),
          data: delivery.payload,
        })
      : JSON.stringify(delivery.payload);

    const signature = signHmacSha256(secret, body);

    const headers: Record<string, string> = isAltApi
      ? {
          'Content-Type': 'application/json',
          'X-AltApi-Event': delivery.event,
          'X-AltApi-Signature': signature,
          'X-Gateway-Delivery': delivery.id,
        }
      : {
          'Content-Type': 'application/json',
          'X-Gateway-Event': delivery.event,
          'X-Gateway-Signature': `sha256=${signature}`,
          'X-Gateway-Delivery': delivery.id,
        };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);

    try {
      const res = await this.fetchFn(delivery.url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });

      if (res.ok) {
        await this.repo.markWebhookDelivered(delivery.id, res.status);
        return;
      }

      await this.handleFailure(delivery, res.status, `HTTP ${res.status}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro de rede no webhook';
      await this.handleFailure(delivery, null, msg);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async handleFailure(
    delivery: WebhookDeliveryRecord,
    statusCode: number | null,
    errorMessage: string
  ): Promise<void> {
    // attempts já foi incrementado no claimDueWebhooks (1 na primeira tentativa)
    const retryIndex = delivery.attempts - 1;
    if (retryIndex < WEBHOOK_RETRY_DELAYS_MS.length) {
      const delayMs = WEBHOOK_RETRY_DELAYS_MS[retryIndex];
      const nextRetryAt = new Date(Date.now() + delayMs);
      await this.repo.scheduleWebhookRetry(delivery.id, nextRetryAt, statusCode, errorMessage);
    } else {
      await this.repo.markWebhookFailed(delivery.id, statusCode, errorMessage);
      logger.error(
        { deliveryId: delivery.id, instanceId: delivery.instance_id, event: delivery.event, error: errorMessage },
        'Webhook falhou definitivamente após todas as retentativas'
      );
    }
  }
}
