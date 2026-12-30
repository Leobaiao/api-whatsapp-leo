import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetEnvCache } from '../src/config/env.js';
import type { GatewayRepository } from '../src/db/repositories.js';
import type { QueueCoordinator } from '../src/queue/worker.js';
import type { InstanceManager } from '../src/wa/manager.js';
import type { WebhookDispatcher } from '../src/webhooks/dispatcher.js';

describe('Documentação OpenAPI 3.1 e Scalar (/openapi.json e /docs)', () => {
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;

  beforeAll(async () => {
    resetEnvCache();
    process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
    process.env.ADMIN_TOKEN = 'admin-secret-token-min-16';
    process.env.CLIENT_TOKEN = 'client-secret-token-min-16';
    process.env.SESSION_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.PUBLIC_BASE_URL = 'https://altapi.altdesk.com.br';
    process.env.ENABLE_LAB = 'false';

    const app = createApp({
      repo: {} as GatewayRepository,
      manager: {} as InstanceManager,
      queueCoordinator: {} as QueueCoordinator,
      webhookDispatcher: {} as WebhookDispatcher,
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serve GET /openapi.json mesmo com ENABLE_LAB=false e documenta todas as rotas principais', async () => {
    const res = await fetch(`${baseUrl}/openapi.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');

    const spec = (await res.json()) as {
      openapi: string;
      components: { securitySchemes: Record<string, unknown> };
      paths: Record<string, unknown>;
      webhooks: Record<string, unknown>;
    };

    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.components.securitySchemes)).toEqual(
      expect.arrayContaining(['AdminTokenHeader', 'AdminBearerAuth', 'InstanceBearerAuth'])
    );

    const requiredPaths = [
      '/health',
      '/media/p/{fileWithExt}',
      '/instance/connect',
      '/instance/status',
      '/instance/logout',
      '/instance/webhook',
      '/messages/text',
      '/messages/media',
      '/messages/buttons',
      '/admin/instances',
      '/admin/instances/{id}',
      '/admin/metrics',
      '/admin/campaigns',
      '/admin/campaigns/{id}',
      '/admin/campaigns/{id}/start',
      '/admin/campaigns/{id}/export.csv',
    ];
    for (const p of requiredPaths) {
      expect(spec.paths[p], `rota ausente no openapi.json: ${p}`).toBeDefined();
    }

    expect(spec.webhooks['message.received']).toBeDefined();
    expect(spec.webhooks['message.status']).toBeDefined();
    expect(spec.webhooks['instance.status']).toBeDefined();
    expect(spec.webhooks['queue.throttled']).toBeDefined();
    expect(spec.webhooks['contact.opted_out']).toBeDefined();
  });

  it('serve GET /docs com HTML do Scalar apontando para /openapi.json', async () => {
    const res = await fetch(`${baseUrl}/docs`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');

    const html = await res.text();
    expect(html).toContain('/openapi.json');
    expect(html).toContain('@scalar/api-reference');
  });
});
