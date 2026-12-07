import { describe, expect, it, vi } from 'vitest';
import { verifyHmacSha256 } from '../src/db/crypto.js';
import type { GatewayRepository } from '../src/db/repositories.js';
import type { WebhookDeliveryRecord } from '../src/types/domain.js';
import { WEBHOOK_RETRY_DELAYS_MS, WebhookDispatcher } from '../src/webhooks/dispatcher.js';

describe('WebhookDispatcher (UC-19 e UC-20)', () => {
  function makeDelivery(attempts = 1): WebhookDeliveryRecord {
    return {
      id: 'deliv-1',
      instance_id: 'inst-1',
      conversation_key: '5511999999999@s.whatsapp.net',
      event: 'message.received',
      url: 'https://cliente.exemplo/webhook',
      payload: { messageId: 'msg-1', text: 'Olá' },
      status: 'PROCESSING',
      attempts,
      last_status_code: null,
      last_error: null,
      next_retry_at: new Date(),
      created_at: new Date(),
      delivered_at: null,
    };
  }

  it('envia headers corretos e assinatura HMAC SHA-256 válida (UC-20)', async () => {
    const markDelivered = vi.fn(async () => undefined);
    const repo = {
      getInstanceById: vi.fn(async () => ({ id: 'inst-1', webhook_secret: 'meu-segredo-123' })),
      markWebhookDelivered: markDelivered,
    } as unknown as GatewayRepository;

    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = String(init?.body ?? '');
      return new Response('ok', { status: 200 });
    });

    const dispatcher = new WebhookDispatcher(repo, fetchMock as typeof fetch);
    await dispatcher.deliverOne(makeDelivery(1));

    expect(markDelivered).toHaveBeenCalledWith('deliv-1', 200);
    expect(capturedHeaders['X-Gateway-Event']).toBe('message.received');
    expect(capturedHeaders['X-Gateway-Delivery']).toBe('deliv-1');
    const hexSig = capturedHeaders['X-Gateway-Signature'].replace(/^sha256=/, '');
    expect(verifyHmacSha256('meu-segredo-123', capturedBody, hexSig)).toBe(true);
  });

  it('agenda backoff exponencial em erro 500 e marca FAILED após esgotar retentativas (UC-19)', async () => {
    const scheduleRetry = vi.fn(async () => undefined);
    const markFailed = vi.fn(async () => undefined);
    const repo = {
      getInstanceById: vi.fn(async () => ({ id: 'inst-1', webhook_secret: 'sec' })),
      scheduleWebhookRetry: scheduleRetry,
      markWebhookFailed: markFailed,
    } as unknown as GatewayRepository;

    const fetchMock = vi.fn(async () => new Response('erro', { status: 500 }));
    const dispatcher = new WebhookDispatcher(repo, fetchMock as typeof fetch);

    // 1ª tentativa (attempts=1) -> agenda 10s
    const before = Date.now();
    await dispatcher.deliverOne(makeDelivery(1));
    expect(scheduleRetry).toHaveBeenCalledTimes(1);
    const scheduledAt = (scheduleRetry.mock.calls[0] as unknown as [string, Date])[1].getTime();
    expect(scheduledAt - before).toBeGreaterThanOrEqual(WEBHOOK_RETRY_DELAYS_MS[0] - 500);

    // 6ª tentativa (attempts=6 > 5 retentativas) -> marca FAILED definitivo
    await dispatcher.deliverOne(makeDelivery(WEBHOOK_RETRY_DELAYS_MS.length + 1));
    expect(markFailed).toHaveBeenCalledWith('deliv-1', 500, 'HTTP 500');
  });
});
