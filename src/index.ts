import fs from 'node:fs/promises';
import { createApp } from './app.js';
import { MultiWorkerCoordinator } from './cluster/coordinator.js';
import { getEnv } from './config/env.js';
import { closePool, getPool, runMigrations } from './db/client.js';
import { GatewayRepository } from './db/repositories.js';
import { CampaignDispatcherJob } from './jobs/campaigns.js';
import { DailyRobotJob } from './jobs/daily-robot.js';
import { RetentionJob } from './jobs/retention.js';
import { QueueCoordinator } from './queue/worker.js';
import { logger } from './utils/logger.js';
import { InstanceManager } from './wa/manager.js';
import { WebhookDispatcher } from './webhooks/dispatcher.js';

async function main(): Promise<void> {
  const env = getEnv();
  await fs.mkdir(env.MEDIA_DIR, { recursive: true });

  const pool = getPool();
  await runMigrations(pool);

  const repo = new GatewayRepository(pool);
  await repo.resetStaleProcessing();

  const webhookDispatcher = new WebhookDispatcher(repo);
  const emitWebhook = webhookDispatcher.emit.bind(webhookDispatcher);

  const manager = new InstanceManager(repo, emitWebhook);
  const queueCoordinator = new QueueCoordinator(repo, manager, emitWebhook);
  const multiWorker = new MultiWorkerCoordinator(repo, manager, queueCoordinator);
  const retentionJob = new RetentionJob(repo);
  const dailyRobot = new DailyRobotJob(repo, queueCoordinator);
  const campaignJob = new CampaignDispatcherJob(repo, queueCoordinator);

  webhookDispatcher.start();
  retentionJob.start();
  dailyRobot.start();
  campaignJob.start();

  // Assume instâncias disponíveis (single ou multi-worker) e restaura sockets (UC-08)
  await multiWorker.start();

  const app = createApp({
    repo,
    manager,
    queueCoordinator,
    webhookDispatcher,
    multiWorker,
    dailyRobot,
    campaignJob,
  });

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        labEnabled: env.ENABLE_LAB,
        multiWorker: env.MULTI_WORKER,
        workerId: env.WORKER_ID,
        mediaStorage: env.MEDIA_STORAGE,
      },
      'WhatsApp Gateway iniciado'
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Encerrando WhatsApp Gateway...');
    server.close();
    dailyRobot.stop();
    campaignJob.stop();
    retentionJob.stop();
    queueCoordinator.stopAll();
    webhookDispatcher.stop();
    await manager.shutdownAll();
    await multiWorker.stop();
    await closePool();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'Falha fatal ao iniciar o WhatsApp Gateway');
  process.exit(1);
});
