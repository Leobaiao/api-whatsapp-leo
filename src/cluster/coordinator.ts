import { getEnv } from '../config/env.js';
import { GatewayRepository } from '../db/repositories.js';
import { QueueCoordinator } from '../queue/worker.js';
import { logger } from '../utils/logger.js';
import { InstanceManager } from '../wa/manager.js';

/**
 * Coordena posse de instâncias e failover entre múltiplos workers usando travas no Postgres (§4 / Fase 4).
 */
export class MultiWorkerCoordinator {
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private rpcTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly repo: GatewayRepository,
    private readonly manager: InstanceManager,
    private readonly queueCoordinator: QueueCoordinator
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const env = getEnv();
    const ttl = env.WORKER_LOCK_TTL_SECONDS;

    // 1. Assume instâncias disponíveis no boot
    await this.claimAndRestore(env.WORKER_ID, ttl);

    if (!env.MULTI_WORKER) {
      // No modo single-worker, garante workers para todas as instâncias
      await this.queueCoordinator.syncAllFromDb();
      return;
    }

    // 2. Heartbeat de renovação de lock e detecção de worker morto
    const heartbeatMs = Math.max(3000, Math.floor((ttl * 1000) / 3));
    this.heartbeatTimer = setInterval(() => {
      void this.tickHeartbeat(env.WORKER_ID, ttl);
    }, heartbeatMs);
    this.heartbeatTimer.unref();

    // 3. Processador de comandos RPC vindos de outros workers
    this.rpcTimer = setInterval(() => {
      void this.processRpcCommands(env.WORKER_ID);
    }, 250);
    this.rpcTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.rpcTimer) {
      clearInterval(this.rpcTimer);
      this.rpcTimer = null;
    }
    const env = getEnv();
    await this.repo.releaseWorkerLocks(env.WORKER_ID).catch(() => undefined);
  }

  private async claimAndRestore(workerId: string, ttlSeconds: number): Promise<void> {
    const claimable = await this.repo.listClaimableRecoverableInstances(workerId);
    for (const inst of claimable) {
      const acquired = await this.repo.claimInstanceLock(inst.id, workerId, ttlSeconds);
      if (!acquired) continue;
      if (!this.manager.hasActiveSocket(inst.id)) {
        logger.info({ instanceId: inst.id, workerId }, 'Worker assumiu instância e iniciará socket');
        this.queueCoordinator.ensureWorker(inst.id);
        await this.manager.connectInstance(inst.id, 'session').catch((err) => {
          logger.error({ err, instanceId: inst.id }, 'Falha ao assumir instância no worker');
        });
      }
    }
  }

  private async tickHeartbeat(workerId: string, ttlSeconds: number): Promise<void> {
    try {
      await this.repo.renewWorkerLocks(workerId, ttlSeconds);
      await this.claimAndRestore(workerId, ttlSeconds);
    } catch (err) {
      logger.error({ err, workerId }, 'Erro no heartbeat multi-worker');
    }
  }

  private async processRpcCommands(workerId: string): Promise<void> {
    try {
      const commands = await this.repo.claimPendingWorkerCommands(workerId);
      for (const cmd of commands) {
        try {
          const result = await this.executeLocalCommand(cmd.instance_id, cmd.command, cmd.payload);
          await this.repo.completeWorkerCommand(cmd.id, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Erro desconhecido';
          await this.repo.failWorkerCommand(cmd.id, msg);
        }
      }
    } catch (err) {
      logger.error({ err, workerId }, 'Erro ao processar comandos RPC entre workers');
    }
  }

  private async executeLocalCommand(
    instanceId: string,
    command: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (command === 'getQrCode') {
      return (await this.manager.getQrCode(instanceId)) as unknown as Record<string, unknown>;
    }
    if (command === 'getPairingCode') {
      const code = await this.manager.getPairingCode(instanceId, String(payload.phone ?? ''));
      return { code };
    }
    if (command === 'restart') {
      await this.manager.restartInstance(instanceId);
      this.queueCoordinator.ensureWorker(instanceId);
      return { restarted: true };
    }
    if (command === 'disconnect') {
      await this.manager.disconnectInstance(instanceId);
      return { disconnected: true };
    }
    if (command === 'readMessage') {
      await this.manager.markMessageAsRead(
        instanceId,
        String(payload.phone ?? ''),
        String(payload.messageId ?? '')
      );
      return { read: true };
    }
    if (command === 'checkPhoneExists') {
      return await this.manager.checkPhoneExists(instanceId, String(payload.phone ?? ''));
    }
    throw new Error(`Comando RPC desconhecido: ${command}`);
  }

  /**
   * Executa localmente se a instância pertencer a este worker (ou se single-worker);
   * caso contrário encaminha via Postgres RPC para o worker dono da instância.
   */
  async runOnInstanceOwner<T extends Record<string, unknown>>(
    instanceId: string,
    command: string,
    payload: Record<string, unknown>,
    localFn: () => Promise<T>
  ): Promise<T> {
    const env = getEnv();
    if (!env.MULTI_WORKER || this.manager.hasActiveSocket(instanceId)) {
      return localFn();
    }

    const inst = await this.repo.getInstanceById(instanceId);
    if (!inst) throw new Error('Instância não encontrada');

    if (!inst.worker_id || inst.worker_id === env.WORKER_ID) {
      await this.repo.claimInstanceLock(instanceId, env.WORKER_ID, env.WORKER_LOCK_TTL_SECONDS);
      return localFn();
    }

    const cmd = await this.repo.enqueueWorkerCommand(inst.worker_id, instanceId, command, payload);
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const current = await this.repo.getWorkerCommand(cmd.id);
      if (current?.status === 'DONE') {
        return (current.result ?? {}) as T;
      }
      if (current?.status === 'ERROR') {
        throw new Error(current.error_message ?? 'Erro remoto no worker');
      }
    }
    throw new Error('Timeout aguardando resposta do worker dono da instância');
  }
}
