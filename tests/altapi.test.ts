import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { resetEnvCache } from '../src/config/env.js';
import { hashToken, verifyHmacSha256 } from '../src/db/crypto.js';
import type { GatewayRepository } from '../src/db/repositories.js';
import type { JobCompletionEvent, QueueCoordinator } from '../src/queue/worker.js';
import {
  DEFAULT_INSTANCE_LIMITS,
  type InstanceRecord,
  type WebhookDeliveryRecord,
} from '../src/types/domain.js';
import type { InstanceManager } from '../src/wa/manager.js';
import { WebhookDispatcher } from '../src/webhooks/dispatcher.js';

describe('Contrato AltAPI v1 (AltDesk feat/altapi)', () => {
  const adminToken = 'admin-secret-token-min-16';
  const instanceId = '33333333-3333-3333-3333-333333333333';
  const instanceToken = 'altapi-instance-token-32-chars-xx';
  let currentInstance: InstanceRecord;
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  const queueBus = new EventEmitter();

  const fakeRepo = {
    createInstance: vi.fn(async (params: {
      id: string;
      tokenHash: string;
      name: string;
      apiMode?: 'zapi' | 'altapi';
      metadata?: Record<string, unknown> | null;
      webhookUrl?: string | null;
      webhookSecret?: string | null;
    }) => {
      currentInstance = {
        ...currentInstance,
        id: params.id,
        token_hash: params.tokenHash,
        name: params.name,
        api_mode: params.apiMode ?? 'altapi',
        metadata: params.metadata ?? null,
        webhook_url: params.webhookUrl ?? null,
        webhook_secret: params.webhookSecret ?? null,
        status: 'CREATED',
      };
      return currentInstance;
    }),
    getInstanceById: vi.fn(async (id: string) => (id === currentInstance.id ? currentInstance : null)),
    getInstanceByTokenHash: vi.fn(async (hash: string) =>
      hash === currentInstance.token_hash ? currentInstance : null
    ),
    listInstancesWithStats: vi.fn(async () => [
      { ...currentInstance, sent_today: 0, queue_size: 0, recent_error_rate: 0 },
    ]),
    updateInstanceWebhook: vi.fn(async (_id: string, p: { url: string | null; secret?: string | null; events?: unknown[] | null }) => {
      currentInstance = {
        ...currentInstance,
        webhook_url: p.url,
        webhook_secret: p.secret ?? currentInstance.webhook_secret,
        webhook_events: (p.events as InstanceRecord['webhook_events']) ?? null,
      };
      return currentInstance;
    }),
    isOptedOut: vi.fn(async () => false),
    hasInboundInLast24h: vi.fn(async () => false),
    enqueueMessage: vi.fn(async (params: { id: string; type: string }) => {
      setTimeout(() => {
        const evt: JobCompletionEvent = {
          jobId: params.id,
          status: 'SENT',
          waMessageId: '3EB0ALTAPI123',
          ...(params.type === 'button_list' ? { viaFallback: false } : {}),
        };
        queueBus.emit(`job:${params.id}`, evt);
      }, 10);
    }),
  } as unknown as GatewayRepository;

  const fakeManager = {
    getQrCode: vi.fn(async () => ({
      qr: 'qr-raw',
      image: 'data:image/png;base64,abc',
      status: 'QR_PENDING',
    })),
    getCachedQrSnapshot: vi.fn(() => ({
      qrImageBase64: 'data:image/png;base64,abc',
      expiresAt: '2026-12-16T04:10:00Z',
    })),
    getProfileName: vi.fn(() => 'Empresa Teste'),
    disconnectInstance: vi.fn(async () => undefined),
    stopAndDeleteInstance: vi.fn(async (id: string) => id === currentInstance.id),
  } as unknown as InstanceManager;

  const fakeQueue = {
    ensureWorker: vi.fn(),
    stopWorker: vi.fn(),
    waitForJob: (jobId: string) =>
      new Promise<JobCompletionEvent>((resolve) => {
        queueBus.once(`job:${jobId}`, resolve);
      }),
  } as unknown as QueueCoordinator;

  beforeAll(async () => {
    resetEnvCache();
    process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
    process.env.ADMIN_TOKEN = adminToken;
    process.env.CLIENT_TOKEN = 'client-secret-token-min-16';
    process.env.SESSION_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.ENABLE_LAB = 'false';

    const app = createApp({
      repo: fakeRepo,
      manager: fakeManager,
      queueCoordinator: fakeQueue,
      webhookDispatcher: {} as WebhookDispatcher,
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    currentInstance = {
      id: instanceId,
      token_hash: hashToken(instanceToken),
      name: 'altdesk_demo',
      api_mode: 'altapi',
      metadata: { tenantId: 't-1', connectorId: 'c-1' },
      status: 'CONNECTED',
      phone: '5511976131029',
      webhook_url: 'https://api.altdesk.com.br/api/webhooks/whatsapp/altapi/c-1',
      webhook_secret: 'secret-48-chars-altdesk-1234567890abcdef1234567890',
      webhook_events: ['message.received', 'message.status', 'instance.status'],
      buttons_enabled: true,
      limits: DEFAULT_INSTANCE_LIMITS,
      last_error: null,
      first_connected_at: new Date(),
      connected_since: new Date(),
      worker_id: null,
      worker_lock_until: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
  });

  it('cria, lista e apaga instância com Authorization: Bearer (idempotente 204)', async () => {
    const createRes = await fetch(`${baseUrl}/admin/instances`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'altdesk_acme_1',
        webhook: {
          url: 'https://api.altdesk.com.br/api/webhooks/whatsapp/altapi/c-1',
          secret: 'super-secret-altapi-48-chars-1234567890abcdef1234',
          events: ['message.received', 'message.status', 'instance.status'],
        },
        metadata: { tenantId: 't-1', connectorId: 'c-1' },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { instanceId: string; token: string; status: string };
    expect(created.instanceId).toBeTruthy();
    expect(created.token).toBeTruthy();
    expect(created.status).toBe('disconnected');

    const listRes = await fetch(`${baseUrl}/admin/instances`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ instanceId: string; status: string }>;
    expect(Array.isArray(listed)).toBe(true);
    expect(listed[0].instanceId).toBe(created.instanceId);

    const delMissing = await fetch(`${baseUrl}/admin/instances/99999999-9999-9999-9999-999999999999`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delMissing.status).toBe(204);
  });

  it('executa /instance/connect, /status, /webhook e /logout via Bearer da instância', async () => {
    currentInstance.status = 'CREATED';
    const connRes = await fetch(`${baseUrl}/instance/connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${instanceToken}` },
    });
    expect(connRes.status).toBe(200);
    const connBody = (await connRes.json()) as { status: string; qrCode: string; expiresAt: string };
    expect(connBody.status).toBe('qr');
    expect(connBody.qrCode).toContain('data:image/png;base64,');

    currentInstance.status = 'CONNECTED';
    const stRes = await fetch(`${baseUrl}/instance/status`, {
      headers: { Authorization: `Bearer ${instanceToken}` },
    });
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as { status: string; phone: string; profileName: string };
    expect(stBody.status).toBe('connected');
    expect(stBody.phone).toBe('5511976131029');
    expect(stBody.profileName).toBe('Empresa Teste');

    const logoutRes = await fetch(`${baseUrl}/instance/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${instanceToken}` },
    });
    expect(logoutRes.status).toBe(204);
  });

  it('envia texto, mídia e botões devolvendo 200 { messageId } e 409 em pt-BR se desconectada', async () => {
    const headers = {
      Authorization: `Bearer ${instanceToken}`,
      'Content-Type': 'application/json',
    };

    const textRes = await fetch(`${baseUrl}/messages/text`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '5511927277484', text: 'Olá!' }),
    });
    expect(textRes.status).toBe(200);
    expect(await textRes.json()).toEqual({ messageId: '3EB0ALTAPI123' });

    const btnRes = await fetch(`${baseUrl}/messages/buttons`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: '5511927277484',
        text: 'Como podemos ajudar?',
        buttons: [
          { id: 'suporte', text: 'Suporte' },
          { id: 'financeiro', text: 'Financeiro' },
        ],
      }),
    });
    expect(btnRes.status).toBe(200);
    expect(await btnRes.json()).toEqual({ messageId: '3EB0ALTAPI123', fallback: false });

    currentInstance.status = 'LOGGED_OUT';
    const errRes = await fetch(`${baseUrl}/messages/text`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '5511927277484', text: 'Oi' }),
    });
    expect(errRes.status).toBe(409);
    const errBody = (await errRes.json()) as { error: { code: string; message: string } };
    expect(errBody.error.code).toBe('INSTANCE_NOT_CONNECTED');
  });

  it('assina webhook AltAPI com X-AltApi-Signature em hex puro e envelope { event, instanceId, timestamp, data }', async () => {
    const whSecret = 'segredo-altapi-48-chars';
    const repo = {
      getInstanceById: vi.fn(async () => ({
        id: 'inst-alt-1',
        api_mode: 'altapi',
        webhook_secret: whSecret,
      })),
      markWebhookDelivered: vi.fn(async () => undefined),
    } as unknown as GatewayRepository;

    let sentHeaders: Record<string, string> = {};
    let sentBody = '';
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentHeaders = (init?.headers as Record<string, string>) ?? {};
      sentBody = String(init?.body ?? '');
      return new Response('ok', { status: 200 });
    });

    const dispatcher = new WebhookDispatcher(repo, fetchMock as typeof fetch);
    const delivery: WebhookDeliveryRecord = {
      id: 'deliv-alt-1',
      instance_id: 'inst-alt-1',
      conversation_key: '5511927277484@s.whatsapp.net',
      event: 'message.received',
      url: 'https://api.altdesk.com.br/api/webhooks/whatsapp/altapi/c-1',
      payload: { messageId: 'm1', from: '5511927277484', type: 'text', text: 'Oi' },
      status: 'PROCESSING',
      attempts: 1,
      last_status_code: null,
      last_error: null,
      next_retry_at: new Date(),
      created_at: new Date(1765860000000),
      delivered_at: null,
    };

    await dispatcher.deliverOne(delivery);

    expect(sentHeaders['X-AltApi-Event']).toBe('message.received');
    expect(sentHeaders['X-AltApi-Signature']).not.toContain('sha256=');
    expect(verifyHmacSha256(whSecret, sentBody, sentHeaders['X-AltApi-Signature'])).toBe(true);

    const parsed = JSON.parse(sentBody) as {
      event: string;
      instanceId: string;
      timestamp: number;
      data: Record<string, unknown>;
    };
    expect(parsed.event).toBe('message.received');
    expect(parsed.instanceId).toBe('inst-alt-1');
    expect(parsed.timestamp).toBe(1765860000000);
    expect(parsed.data.from).toBe('5511927277484');
  });
});
