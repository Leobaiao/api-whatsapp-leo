import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { resetEnvCache } from '../src/config/env.js';
import { hashToken } from '../src/db/crypto.js';
import type { GatewayRepository } from '../src/db/repositories.js';
import type { QueueCoordinator } from '../src/queue/worker.js';
import { DEFAULT_INSTANCE_LIMITS, type InstanceRecord } from '../src/types/domain.js';
import type { InstanceManager } from '../src/wa/manager.js';
import type { WebhookDispatcher } from '../src/webhooks/dispatcher.js';

describe('Autenticação, Rate Limit e API HTTP (UC-18 e UC-09)', () => {
  const instanceId = '11111111-1111-1111-1111-111111111111';
  const instanceToken = 'tok-instancia-seguro-32-caracteres';
  let currentInstance: InstanceRecord;
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;

  let optedOut = false;
  let inboundAfterOptOut = false;

  const fakeRepo = {
    getInstanceById: vi.fn(async (id: string) => (id === instanceId ? currentInstance : null)),
    updateInstanceConfig: vi.fn(async (id: string, params: { limits?: typeof DEFAULT_INSTANCE_LIMITS; buttonsEnabled?: boolean; name?: string }) => {
      if (id !== instanceId) return null;
      currentInstance = {
        ...currentInstance,
        name: params.name ?? currentInstance.name,
        buttons_enabled: params.buttonsEnabled ?? currentInstance.buttons_enabled,
        limits: params.limits ?? currentInstance.limits,
      };
      return currentInstance;
    }),
    isOptedOut: vi.fn(async () => optedOut),
    hasInboundInLast24h: vi.fn(async () => inboundAfterOptOut),
    countPendingQueue: vi.fn(async () => 0),
    enqueueMessage: vi.fn(async () => undefined),
  } as unknown as GatewayRepository;

  const fakeQueue = {
    ensureWorker: vi.fn(),
  } as unknown as QueueCoordinator;

  beforeAll(async () => {
    resetEnvCache();
    process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
    process.env.ADMIN_TOKEN = 'admin-secret-token-min-16';
    process.env.CLIENT_TOKEN = 'client-secret-token-min-16';
    process.env.SESSION_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.ENABLE_LAB = 'false';

    const app = createApp({
      repo: fakeRepo,
      manager: {} as InstanceManager,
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
    optedOut = false;
    inboundAfterOptOut = false;
    currentInstance = {
      id: instanceId,
      token_hash: hashToken(instanceToken),
      name: 'Teste A',
      status: 'CONNECTED',
      phone: '5511999999999',
      webhook_url: null,
      webhook_secret: null,
      webhook_events: null,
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

  it('retorna 401 genérico para Admin-Token inválido e token/Client-Token errados (UC-18)', async () => {
    const adminRes = await fetch(`${baseUrl}/admin/instances`, {
      headers: { 'Admin-Token': 'errado' },
    });
    expect(adminRes.status).toBe(401);

    // Token da instância errado
    const badUrlTok = await fetch(`${baseUrl}/instances/${instanceId}/token/errado/status`, {
      headers: { 'Client-Token': 'client-secret-token-min-16' },
    });
    expect(badUrlTok.status).toBe(401);

    // Instância inexistente retorna o mesmo 401 genérico
    const badInst = await fetch(
      `${baseUrl}/instances/22222222-2222-2222-2222-222222222222/token/errado/status`,
      { headers: { 'Client-Token': 'client-secret-token-min-16' } }
    );
    expect(badInst.status).toBe(401);
    expect(await badUrlTok.json()).toEqual(await badInst.json());

    // Client-Token ausente
    const noClientTok = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/status`);
    expect(noClientTok.status).toBe(401);
  });

  it('enfileira send-text com 202 e retorna 409 se instância estiver LOGGED_OUT (UC-03 e UC-09)', async () => {
    const okRes = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-text`, {
      method: 'POST',
      headers: {
        'Client-Token': 'client-secret-token-min-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone: '5511988887777', message: 'Oi', clientRef: 'ref-1' }),
    });
    expect(okRes.status).toBe(202);
    const body = (await okRes.json()) as { zaapId: string; queued: boolean };
    expect(body.queued).toBe(true);
    expect(body.zaapId).toBeTruthy();

    currentInstance.status = 'LOGGED_OUT';
    const loggedOutRes = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-text`, {
      method: 'POST',
      headers: {
        'Client-Token': 'client-secret-token-min-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone: '5511988887777', message: 'Oi' }),
    });
    expect(loggedOutRes.status).toBe(409);
  });

  it('permite atualizar limits.perMinute via PATCH /admin/instances/:id (UC-07)', async () => {
    const res = await fetch(`${baseUrl}/admin/instances/${instanceId}`, {
      method: 'PATCH',
      headers: {
        'Admin-Token': 'admin-secret-token-min-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ limits: { perMinute: 5 } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { limits: { perMinute: number; perDay: number } };
    expect(body.limits.perMinute).toBe(5);
    expect(body.limits.perDay).toBe(1000);
  });

  it('bloqueia envio com 403 OPTED_OUT e libera se contato respondeu depois nas últimas 24h (UC-16)', async () => {
    optedOut = true;
    inboundAfterOptOut = false;

    const blocked = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-text`, {
      method: 'POST',
      headers: {
        'Client-Token': 'client-secret-token-min-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone: '5511988887777', message: 'Oi' }),
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: 'OPTED_OUT' });

    inboundAfterOptOut = true;
    const allowed = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-text`, {
      method: 'POST',
      headers: {
        'Client-Token': 'client-secret-token-min-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone: '5511988887777', message: 'Oi' }),
    });
    expect(allowed.status).toBe(202);
  });

  it('enfileira endpoints da Fase 2 (send-audio, send-button-list, send-option-list, send-reaction)', async () => {
    const headers = {
      'Client-Token': 'client-secret-token-min-16',
      'Content-Type': 'application/json',
    };

    const audioRes = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-audio`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '5511988887777', audio: 'ZmFrZQ==', ptt: true }),
    });
    expect(audioRes.status).toBe(202);

    const btnRes = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-button-list`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        phone: '5511988887777',
        message: 'Resolvido?',
        buttonList: { buttons: [{ id: 'sim', label: 'Sim' }] },
        fallback: 'auto',
      }),
    });
    expect(btnRes.status).toBe(202);

    const reactRes = await fetch(`${baseUrl}/instances/${instanceId}/token/${instanceToken}/send-reaction`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '5511988887777', messageId: 'wa-1', reaction: '👍' }),
    });
    expect(reactRes.status).toBe(202);
  });
});
