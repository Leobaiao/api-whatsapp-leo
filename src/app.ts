import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { MultiWorkerCoordinator } from './cluster/coordinator.js';
import { getEnv } from './config/env.js';
import { GatewayRepository } from './db/repositories.js';
import { createAdminRouter } from './http/admin.routes.js';
import { createAltApiInstanceRouter, createAltApiMessagesRouter } from './http/altapi.routes.js';
import { createCampaignsAdminRouter, createCampaignUiRouter } from './http/campaigns.routes.js';
import { createDocsRouter } from './http/docs.routes.js';
import { createInstanceRouter } from './http/instance.routes.js';
import { createMediaRouter } from './http/media.routes.js';
import {
  createInstanceRateLimiter,
  createIpRateLimiter,
  createRequireInstanceAuth,
  createRequireInstanceBearerAuth,
  requestLoggerMiddleware,
  requireAdminToken,
} from './http/middlewares.js';
import { CampaignDispatcherJob } from './jobs/campaigns.js';
import { DailyRobotJob } from './jobs/daily-robot.js';
import { createLabRouter } from './lab/lab.routes.js';
import { QueueCoordinator } from './queue/worker.js';
import { logger } from './utils/logger.js';
import { InstanceManager } from './wa/manager.js';
import { WebhookDispatcher } from './webhooks/dispatcher.js';

export function createApp(deps: {
  repo: GatewayRepository;
  manager: InstanceManager;
  queueCoordinator: QueueCoordinator;
  webhookDispatcher: WebhookDispatcher;
  multiWorker?: MultiWorkerCoordinator;
  dailyRobot?: DailyRobotJob;
  campaignJob?: CampaignDispatcherJob;
}) {
  const env = getEnv();
  const app = express();

  app.set('trust proxy', 1);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(express.json({ limit: '15mb' }));
  app.use(requestLoggerMiddleware);
  app.use(createIpRateLimiter());

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'whatsapp-gateway', workerId: env.WORKER_ID });
  });

  app.use(
    '/admin/campaigns',
    requireAdminToken,
    createCampaignsAdminRouter({
      repo: deps.repo,
      campaignJob: deps.campaignJob,
      queueCoordinator: deps.queueCoordinator,
    })
  );

  app.use(
    '/admin',
    requireAdminToken,
    createAdminRouter({
      repo: deps.repo,
      manager: deps.manager,
      queueCoordinator: deps.queueCoordinator,
      webhookDispatcher: deps.webhookDispatcher,
      dailyRobot: deps.dailyRobot,
    })
  );

  app.use(
    '/instances/:id/token/:token',
    createInstanceRateLimiter(),
    createRequireInstanceAuth(deps.repo),
    createInstanceRouter({
      repo: deps.repo,
      manager: deps.manager,
      queueCoordinator: deps.queueCoordinator,
      multiWorker: deps.multiWorker,
    })
  );

  app.use(
    '/instance',
    createInstanceRateLimiter(),
    createRequireInstanceBearerAuth(deps.repo),
    createAltApiInstanceRouter({
      repo: deps.repo,
      manager: deps.manager,
      queueCoordinator: deps.queueCoordinator,
      multiWorker: deps.multiWorker,
    })
  );

  app.use(
    '/messages',
    createInstanceRateLimiter(),
    createRequireInstanceBearerAuth(deps.repo),
    createAltApiMessagesRouter({
      repo: deps.repo,
      queueCoordinator: deps.queueCoordinator,
    })
  );

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const uiPublicDir = [
    path.join(__dirname, 'ui', 'public'),
    path.join(process.cwd(), 'src', 'ui', 'public'),
    path.join(process.cwd(), 'dist', 'ui', 'public'),
  ].find((p) => fs.existsSync(p));
  if (uiPublicDir) {
    app.use('/ui', express.static(uiPublicDir));
  }

  app.use('/media', createMediaRouter(deps.repo));
  app.use('/campaigns', createCampaignUiRouter());
  app.use(createDocsRouter());

  if (env.ENABLE_LAB) {
    app.use(
      '/lab',
      createLabRouter({
        repo: deps.repo,
        manager: deps.manager,
        queueCoordinator: deps.queueCoordinator,
      })
    );
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err }, 'Erro interno não tratado na API HTTP');
    res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
  });

  return app;
}
