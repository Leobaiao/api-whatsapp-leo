import { EventEmitter } from 'node:events';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayRepository } from '../src/db/repositories.js';
import { DEFAULT_INSTANCE_LIMITS, type InstanceRecord, type InstanceStatus } from '../src/types/domain.js';
import { InstanceManager, type SocketLike } from '../src/wa/manager.js';

class FakeSocket extends EventEmitter implements SocketLike {
  ev = {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      this.on(event, listener);
    },
  };
  user = { id: '5511999990000:1@s.whatsapp.net' };
  requestPairingCode = vi.fn(async () => 'ABCD-1234');
  sendPresenceUpdate = vi.fn(async () => undefined);
  sendMessage = vi.fn(async () => ({ key: { id: 'wa-msg-1' } }) as never);
  readMessages = vi.fn(async () => undefined);
  onWhatsApp = vi.fn(async (jid: string) => [{ exists: true, jid }]);
  logout = vi.fn(async () => undefined);
  end = vi.fn();
}

describe('InstanceManager máquina de estados (UC-01, UC-08, UC-09)', () => {
  function setup() {
    let inst: InstanceRecord = {
      id: 'inst-1',
      token_hash: 'hash',
      name: 'Teste A',
      status: 'CREATED',
      phone: null,
      webhook_url: 'https://exemplo/wh',
      webhook_secret: 'sec',
      webhook_events: null,
      buttons_enabled: true,
      limits: DEFAULT_INSTANCE_LIMITS,
      last_error: null,
      first_connected_at: null,
      connected_since: null,
      worker_id: null,
      worker_lock_until: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const statusHistory: InstanceStatus[] = [];
    const emittedWebhooks: Array<{ event: string; payload: Record<string, unknown> }> = [];
    let currentSock = new FakeSocket();

    const repo = {
      getInstanceById: vi.fn(async () => inst),
      listRecoverableInstances: vi.fn(async () =>
        inst.status === 'CONNECTED' || inst.status === 'RECONNECTING' ? [inst] : []
      ),
      updateInstanceStatus: vi.fn(async (_id: string, status: InstanceStatus, opts?: { phone?: string | null; lastError?: string | null }) => {
        inst = {
          ...inst,
          status,
          phone: opts?.phone ?? inst.phone,
          last_error: opts?.lastError ?? null,
        };
        statusHistory.push(status);
        return inst;
      }),
      clearInstanceSession: vi.fn(async () => undefined),
      recordInboundMessage: vi.fn(async () => undefined),
      updateMessageStatusByWaId: vi.fn(async () => null),
    } as unknown as GatewayRepository;

    const emitWebhook = vi.fn(async (_id: string, event: string, _conv: string, payload: Record<string, unknown>) => {
      emittedWebhooks.push({ event, payload });
    });

    const manager = new InstanceManager(
      repo,
      emitWebhook,
      async () => {
        currentSock = new FakeSocket();
        return currentSock;
      },
      async () => ({
        state: { creds: {} as never, keys: { get: async () => ({}), set: async () => undefined } },
        saveCreds: async () => undefined,
      })
    );

    return {
      manager,
      repo,
      statusHistory,
      emittedWebhooks,
      getSock: () => currentSock,
      getInst: () => inst,
    };
  }

  it('transita CREATED -> QR_PENDING -> CONNECTED -> LOGGED_OUT e restaura no boot', async () => {
    const { manager, repo, statusHistory, emittedWebhooks, getSock, getInst } = setup();

    // Inicia conexão por QR
    const qrPromise = manager.getQrCode('inst-1');
    await new Promise((r) => setTimeout(r, 30));
    getSock().emit('connection.update', { qr: 'fake-qr-string' });
    const qrRes = await qrPromise;
    expect(qrRes.qr).toBe('fake-qr-string');
    expect(qrRes.image).toMatch(/^data:image\/png;base64,/);
    expect(getInst().status).toBe('QR_PENDING');

    // Conecta
    getSock().emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 20));
    expect(getInst().status).toBe('CONNECTED');
    expect(getInst().phone).toBe('5511999990000');

    // Simula reinício (UC-08): restaura instância CONNECTED sem QR
    await manager.restoreConnectedInstances();
    expect(repo.listRecoverableInstances).toHaveBeenCalled();

    // Desconecta no celular (UC-09)
    getSock().emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(getInst().status).toBe('LOGGED_OUT');
    expect(repo.clearInstanceSession).toHaveBeenCalledWith('inst-1');
    expect(statusHistory).toEqual(['QR_PENDING', 'CONNECTED', 'LOGGED_OUT']);
    expect(emittedWebhooks.some((w) => w.event === 'instance.status' && w.payload.status === 'LOGGED_OUT')).toBe(true);
  });

  it('volta para CREATED se QR expirar mais de 5 vezes (§5.2)', async () => {
    const { manager, getSock, getInst } = setup();

    const qrPromise = manager.getQrCode('inst-1');
    await new Promise((r) => setTimeout(r, 30));
    for (let i = 1; i <= 6; i += 1) {
      getSock().emit('connection.update', { qr: `qr-${i}` });
      await new Promise((r) => setTimeout(r, 10));
    }
    await qrPromise;

    expect(getInst().status).toBe('CREATED');
    expect(getSock().end).toHaveBeenCalled();
  });

  it('reconecta imediatamente ao receber 515 (restartRequired) após leitura do QR', async () => {
    const { manager, getSock, getInst } = setup();

    const qrPromise = manager.getQrCode('inst-1');
    await new Promise((r) => setTimeout(r, 30));
    const firstSock = getSock();
    firstSock.emit('connection.update', { qr: 'qr-pairing' });
    await qrPromise;
    expect(getInst().status).toBe('QR_PENDING');

    // Simula WhatsApp fechando socket temporário com 515 após escanear o QR
    firstSock.emit('creds.update', {});
    firstSock.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired }, message: 'Stream Errored (restart required)' } },
    });
    await new Promise((r) => setTimeout(r, 40));

    // Novo socket deve ter sido criado automaticamente e completar com open -> CONNECTED
    const secondSock = getSock();
    expect(secondSock).not.toBe(firstSock);
    secondSock.emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 20));
    expect(getInst().status).toBe('CONNECTED');
  });
});
