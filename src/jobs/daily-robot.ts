import crypto from 'node:crypto';
import { getEnv } from '../config/env.js';
import { GatewayRepository } from '../db/repositories.js';
import { QueueCoordinator } from '../queue/worker.js';
import type { DailyTestRunRecord } from '../types/domain.js';
import { logger } from '../utils/logger.js';

/**
 * Robô de teste real diário (§12 de definições / §2 de casos de teste).
 * Executa UC-03, UC-11, UC-12, UC-14 e UC-15 entre os números de teste às 7h
 * e alerta Tony e Leo se houver 2 dias seguidos de falha em botões.
 */
export class DailyRobotJob {
  private timer: NodeJS.Timeout | null = null;
  private lastRunDate: string | null = null;

  constructor(
    private readonly repo: GatewayRepository,
    private readonly queueCoordinator: QueueCoordinator
  ) {}

  start(): void {
    const env = getEnv();
    if (!env.DAILY_TEST_ENABLED || this.timer) return;

    this.timer = setInterval(() => {
      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10);
      if (now.getHours() === env.DAILY_TEST_CRON_HOUR && this.lastRunDate !== dateStr) {
        this.lastRunDate = dateStr;
        void this.runNow().catch((err) => {
          logger.error({ err }, 'Erro na execução automática do robô diário');
        });
      }
    }, 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runNow(overrideInstanceId?: string, overrideTargetPhone?: string): Promise<DailyTestRunRecord> {
    const env = getEnv();
    const instanceId = overrideInstanceId ?? env.DAILY_TEST_INSTANCE_A_ID;
    const targetPhone = (overrideTargetPhone ?? env.DAILY_TEST_TARGET_PHONE ?? '').replace(/\D/g, '');

    if (!instanceId || !targetPhone) {
      throw new Error('DAILY_TEST_INSTANCE_A_ID e DAILY_TEST_TARGET_PHONE precisam estar configurados');
    }

    const inst = await this.repo.getInstanceById(instanceId);
    if (!inst || inst.status !== 'CONNECTED') {
      throw new Error(`Instância do robô diário não está CONNECTED (status=${inst?.status ?? 'N/A'})`);
    }

    this.queueCoordinator.ensureWorker(instanceId);

    const jobs: Array<{ name: 'uc03' | 'uc11' | 'uc12' | 'uc14' | 'uc15'; id: string }> = [];

    const enqueue = async (
      name: 'uc03' | 'uc11' | 'uc12' | 'uc14' | 'uc15',
      type: 'text' | 'button_list' | 'button_actions' | 'option_list',
      payload: Record<string, unknown>
    ) => {
      const id = crypto.randomUUID();
      await this.repo.enqueueMessage({
        id,
        instanceId,
        phone: targetPhone,
        type,
        payload,
        clientRef: `daily-robot-${name}`,
      });
      jobs.push({ name, id });
    };

    await enqueue('uc03', 'text', {
      message: `[Robô Diário] UC-03 Texto ${new Date().toISOString()}`,
    });
    await enqueue('uc11', 'button_list', {
      message: '[Robô Diário] UC-11 Botões de resposta?',
      footer: 'AltDesk Teste',
      buttonList: {
        buttons: [
          { id: 'sim', label: 'Sim, resolvido' },
          { id: 'nao', label: 'Não, reabrir' },
        ],
      },
      fallback: 'never', // testa especificamente se o envio nativo de botão funcionou
    });
    await enqueue('uc12', 'button_list', {
      message: '[Robô Diário] UC-12 Plano B numerado?',
      buttonList: {
        buttons: [
          { id: 'sim', label: 'Sim' },
          { id: 'nao', label: 'Não' },
        ],
      },
      fallback: 'always',
    });
    await enqueue('uc14', 'button_actions', {
      message: '[Robô Diário] UC-14 Botões de ação',
      buttonActions: [
        { type: 'URL', label: 'Abrir site', url: 'https://altdesk.com.br' },
        { type: 'COPY', label: 'Copiar código', code: '34191.79001' },
      ],
      fallback: 'never',
    });
    await enqueue('uc15', 'option_list', {
      message: '[Robô Diário] UC-15 Lista de opções',
      buttonLabel: 'Ver opções',
      optionList: {
        title: 'Assuntos',
        sections: [
          {
            title: 'Suporte',
            rows: [
              { id: 'impressora', title: 'Impressora' },
              { id: 'rede', title: 'Rede' },
            ],
          },
        ],
      },
      fallback: 'never',
    });

    // Aguarda até 90s pelo processamento da fila do robô
    const results: Record<string, { ok: boolean; status: string; error?: string | null }> = {};
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      let pending = false;
      for (const j of jobs) {
        if (results[j.name]) continue;
        const rows = await this.repo.listPendingQueue(instanceId, 100);
        const stillQueued = rows.some((r) => r.id === j.id);
        if (stillQueued) {
          pending = true;
          continue;
        }
        const statusRow = await this.repo.getQueueJobStatus(j.id);
        results[j.name] = {
          ok: statusRow?.status === 'SENT',
          status: statusRow?.status ?? 'UNKNOWN',
          error: statusRow?.error_message ?? null,
        };
      }
      if (!pending && Object.keys(results).length === jobs.length) break;
      await new Promise((r) => setTimeout(r, 1500));
    }

    const uc03Ok = Boolean(results.uc03?.ok);
    const uc11Ok = Boolean(results.uc11?.ok);
    const uc12Ok = Boolean(results.uc12?.ok);
    const uc14Ok = Boolean(results.uc14?.ok);
    const uc15Ok = Boolean(results.uc15?.ok);
    const buttonsFailed = !(uc11Ok && uc14Ok && uc15Ok);

    // Verifica histórico para alerta após 2 dias seguidos de botão falhando (§12)
    const previousRuns = await this.repo.getRecentDailyTestRuns(1);
    let alertSent = false;
    if (buttonsFailed && previousRuns[0]?.buttons_failed) {
      const alertPhones = (env.DAILY_TEST_ALERT_PHONES ?? '')
        .split(',')
        .map((s) => s.replace(/\D/g, ''))
        .filter((s) => s.length >= 10);

      for (const alertPhone of alertPhones) {
        await this.repo.enqueueMessage({
          id: crypto.randomUUID(),
          instanceId,
          phone: alertPhone,
          type: 'text',
          payload: {
            message:
              'ALERTA Gateway WhatsApp: botões nativos falharam 2 dias seguidos no teste diário. Recomendado ativar buttonsEnabled=false (Plano B).',
          },
          clientRef: 'daily-robot-alert',
        });
        alertSent = true;
      }
    }

    return this.repo.recordDailyTestRun({
      instanceId,
      targetPhone,
      uc03Ok,
      uc11Ok,
      uc12Ok,
      uc14Ok,
      uc15Ok,
      buttonsFailed,
      alertSent,
      details: results,
    });
  }
}
