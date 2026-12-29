import { EventEmitter } from 'node:events';
import { GatewayRepository } from '../db/repositories.js';
import { logger, maskPhone } from '../utils/logger.js';
import { InstanceManager, toWhatsAppJid, type WebhookEmitFn } from '../wa/manager.js';
import {
  computeTypingDelayMs,
  evaluateThrottle,
  isRestrictionError,
  randomInt,
  shouldTriggerSafetyPause,
  startOfUtcDay,
} from './limits.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface JobCompletionEvent {
  jobId: string;
  status: 'SENT' | 'FAILED';
  waMessageId?: string;
  viaFallback?: boolean;
  error?: string;
}

export interface InstanceThrottleState {
  limitName: 'perMinute' | 'perHour' | 'perDay' | 'newChatsPerDay';
  resumeAt: string;
  warmupFactor: number;
  cap: number;
  current: number;
  updatedAt: string;
}

export class InstanceQueueWorker {
  private running = false;
  private lastThrottleKey: string | null = null;
  private throttleState: InstanceThrottleState | null = null;

  constructor(
    private readonly instanceId: string,
    private readonly repo: GatewayRepository,
    private readonly manager: InstanceManager,
    private readonly emitWebhook: WebhookEmitFn,
    private readonly onJobDone?: (evt: JobCompletionEvent) => void
  ) {}

  getThrottleState(): InstanceThrottleState | null {
    return this.throttleState;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const instance = await this.repo.getInstanceById(this.instanceId);
        if (!instance || instance.status !== 'CONNECTED') {
          this.lastThrottleKey = null;
          this.throttleState = null;
          await sleep(1500);
          continue;
        }

        // 1. Parada de segurança (>10% de erro nos últimos 50 envios)
        const stats = await this.repo.getRecentSendStats(this.instanceId, 50);
        if (shouldTriggerSafetyPause(stats)) {
          const reason = `Parada de segurança: ${stats.failed}/${stats.total} falhas nos últimos envios (>10%)`;
          logger.warn({ instanceId: this.instanceId, stats }, reason);
          await this.manager.pauseInstance(this.instanceId, reason);
          await sleep(2000);
          continue;
        }

        // 2. Verifica se existe próximo job pronto antes de checar limites por contato
        const nextPhone = await this.repo.peekNextJobPhone(this.instanceId);
        if (!nextPhone) {
          this.lastThrottleKey = null;
          this.throttleState = null;
          await sleep(400);
          continue;
        }

        const now = new Date();
        const [sentLastMinute, sentLastHour, sentToday, newChatsToday, isNewChat] = await Promise.all([
          this.repo.countOutboundSince(this.instanceId, new Date(now.getTime() - 60_000)),
          this.repo.countOutboundSince(this.instanceId, new Date(now.getTime() - 3_600_000)),
          this.repo.countOutboundSince(this.instanceId, startOfUtcDay(now)),
          this.repo.countNewChatsToday(this.instanceId),
          this.repo.isNewChatForPhone(this.instanceId, nextPhone),
        ]);

        const throttle = evaluateThrottle({
          limits: instance.limits,
          firstConnectedAt: instance.first_connected_at,
          sentLastMinute,
          sentLastHour,
          sentToday,
          newChatsToday,
          isNewChat,
          now,
        });

        if (throttle.blocked && throttle.resumeAt && throttle.limitName) {
          this.throttleState = {
            limitName: throttle.limitName,
            resumeAt: throttle.resumeAt.toISOString(),
            warmupFactor: throttle.warmupFactor ?? 1,
            cap: throttle.cap ?? 0,
            current: throttle.current ?? 0,
            updatedAt: now.toISOString(),
          };
          const key = `${throttle.limitName}:${Math.floor(throttle.resumeAt.getTime() / 10000)}`;
          if (this.lastThrottleKey !== key) {
            this.lastThrottleKey = key;
            await this.emitWebhook(this.instanceId, 'queue.throttled', '_instance', {
              limit: throttle.limitName,
              resumeAt: throttle.resumeAt.toISOString(),
            });
          }
          const waitMs = Math.min(5000, Math.max(1000, throttle.resumeAt.getTime() - Date.now()));
          await sleep(waitMs);
          continue;
        }

        this.lastThrottleKey = null;
        this.throttleState = null;

        // 3. Pop FIFO atômico
        const job = await this.repo.popNextJob(this.instanceId);
        if (!job) {
          await sleep(300);
          continue;
        }

        const chatId = toWhatsAppJid(job.phone);

        try {
          if (instance.limits.typingIndicator) {
            await this.manager.sendPresence(this.instanceId, job.phone, 'composing');
            await sleep(computeTypingDelayMs(job.payload));
          }

          const sendRes = await this.manager.sendQueuedJobDetailed(job);
          const waMessageId = sendRes.waMessageId;
          await this.repo.markJobSent(job.id);
          await this.repo.recordOutboundMessage({
            instanceId: this.instanceId,
            queueId: job.id,
            waMessageId,
            phone: job.phone,
            chatId,
            type: job.type,
            status: 'SENT',
            clientRef: job.client_ref,
          });

          this.onJobDone?.({
            jobId: job.id,
            status: 'SENT',
            waMessageId,
            viaFallback: sendRes.viaFallback,
          });

          if (instance.api_mode === 'altapi') {
            await this.emitWebhook(this.instanceId, 'message.status', chatId, {
              messageId: waMessageId,
              status: 'sent',
            });
          } else {
            await this.emitWebhook(this.instanceId, 'message.sent', chatId, {
              zaapId: job.id,
              messageId: waMessageId,
              clientRef: job.client_ref,
            });
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Erro desconhecido ao enviar mensagem';
          logger.warn(
            { instanceId: this.instanceId, jobId: job.id, phone: maskPhone(job.phone), err: errMsg },
            'Falha ao enviar item da fila'
          );
          await this.repo.markJobFailed(job.id, errMsg);
          await this.repo.recordOutboundMessage({
            instanceId: this.instanceId,
            queueId: job.id,
            phone: job.phone,
            chatId,
            type: job.type,
            status: 'FAILED',
            errorMessage: errMsg,
            clientRef: job.client_ref,
          });
          this.onJobDone?.({ jobId: job.id, status: 'FAILED', error: errMsg });
          await this.emitWebhook(this.instanceId, 'message.status', chatId, {
            ...(instance.api_mode === 'altapi' ? {} : { zaapId: job.id }),
            messageId: job.id,
            status: instance.api_mode === 'altapi' ? 'failed' : 'FAILED',
            error: errMsg,
          });

          // Reavalia parada de segurança imediatamente após falha (UC-21 / §8 restrição)
          if (isRestrictionError(errMsg)) {
            await this.manager.pauseInstance(
              this.instanceId,
              `Parada de segurança: sinal de restrição do WhatsApp (${errMsg})`
            );
            continue;
          }
          const postFailStats = await this.repo.getRecentSendStats(this.instanceId, 50);
          if (shouldTriggerSafetyPause(postFailStats)) {
            const reason = `Parada de segurança: ${postFailStats.failed}/${postFailStats.total} falhas nos últimos envios (>10%)`;
            await this.manager.pauseInstance(this.instanceId, reason);
            continue;
          }
        }

        // 4. Intervalo aleatório entre minDelay e maxDelay segundos (padrão 3-8s)
        const delayMs = randomInt(instance.limits.minDelay * 1000, instance.limits.maxDelay * 1000);
        await sleep(delayMs);
      } catch (loopErr) {
        logger.error({ err: loopErr, instanceId: this.instanceId }, 'Erro no loop da fila da instância');
        await sleep(2000);
      }
    }
  }
}

export class QueueCoordinator extends EventEmitter {
  private readonly workers = new Map<string, InstanceQueueWorker>();

  constructor(
    private readonly repo: GatewayRepository,
    private readonly manager: InstanceManager,
    private readonly emitWebhook: WebhookEmitFn
  ) {
    super();
  }

  ensureWorker(instanceId: string): void {
    if (this.workers.has(instanceId)) return;
    const worker = new InstanceQueueWorker(
      instanceId,
      this.repo,
      this.manager,
      this.emitWebhook,
      (evt) => this.emit(`job:${evt.jobId}`, evt)
    );
    this.workers.set(instanceId, worker);
    worker.start();
  }

  getThrottleState(instanceId: string): InstanceThrottleState | null {
    return this.workers.get(instanceId)?.getThrottleState() ?? null;
  }

  waitForJob(jobId: string, timeoutMs = 25_000): Promise<JobCompletionEvent> {
    return new Promise((resolve, reject) => {
      const eventName = `job:${jobId}`;
      const timer = setTimeout(() => {
        this.off(eventName, handler);
        reject(new Error('TIMEOUT_WAITING_FOR_SEND'));
      }, timeoutMs);

      const handler = (evt: JobCompletionEvent) => {
        clearTimeout(timer);
        resolve(evt);
      };
      this.once(eventName, handler);
    });
  }

  stopWorker(instanceId: string): void {
    const worker = this.workers.get(instanceId);
    if (worker) {
      worker.stop();
      this.workers.delete(instanceId);
    }
  }

  async syncAllFromDb(): Promise<void> {
    const instances = await this.repo.listInstancesWithStats();
    for (const inst of instances) {
      this.ensureWorker(inst.id);
    }
  }

  stopAll(): void {
    for (const worker of this.workers.values()) {
      worker.stop();
    }
    this.workers.clear();
  }
}
