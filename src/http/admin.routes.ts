import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { generateToken, hashToken } from '../db/crypto.js';
import { GatewayRepository } from '../db/repositories.js';
import { sanitizeLimits } from '../queue/limits.js';
import { QueueCoordinator } from '../queue/worker.js';
import { DailyRobotJob } from '../jobs/daily-robot.js';
import { WebhookDispatcher } from '../webhooks/dispatcher.js';
import { InstanceManager } from '../wa/manager.js';

const createInstanceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  webhookUrl: z.string().url().optional().nullable(),
  webhookSecret: z.string().min(8).max(128).optional().nullable(),
  limits: z
    .object({
      minDelay: z.number().optional(),
      maxDelay: z.number().optional(),
      perMinute: z.number().optional(),
      perHour: z.number().optional(),
      perDay: z.number().optional(),
      newChatsPerDay: z.number().optional(),
      typingIndicator: z.boolean().optional(),
    })
    .optional(),
});

const patchInstanceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  buttonsEnabled: z.boolean().optional(),
  limits: createInstanceSchema.shape.limits,
});

export function createAdminRouter(params: {
  repo: GatewayRepository;
  manager: InstanceManager;
  queueCoordinator: QueueCoordinator;
  webhookDispatcher: WebhookDispatcher;
  dailyRobot?: DailyRobotJob;
}): Router {
  const { repo, manager, queueCoordinator, webhookDispatcher, dailyRobot } = params;
  const router = Router();

  // POST /admin/instances
  router.post('/instances', async (req, res, next) => {
    try {
      const parsed = createInstanceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }

      const id = crypto.randomUUID();
      const plainToken = generateToken(32);
      const tokenHash = hashToken(plainToken);
      const webhookSecret =
        parsed.data.webhookSecret ?? (parsed.data.webhookUrl ? generateToken(24) : null);
      const limits = sanitizeLimits(parsed.data.limits);

      const created = await repo.createInstance({
        id,
        tokenHash,
        name: parsed.data.name,
        webhookUrl: parsed.data.webhookUrl ?? null,
        webhookSecret,
        limits,
      });

      queueCoordinator.ensureWorker(created.id);

      res.status(201).json({
        id: created.id,
        token: plainToken,
        name: created.name,
        status: created.status,
        webhookUrl: created.webhook_url,
        webhookSecret,
        limits: created.limits,
        createdAt: created.created_at,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /admin/instances
  router.get('/instances', async (_req, res, next) => {
    try {
      const list = await repo.listInstancesWithStats();
      res.json({
        instances: list.map((inst) => ({
          id: inst.id,
          name: inst.name,
          status: inst.status,
          phone: inst.phone,
          webhookUrl: inst.webhook_url,
          buttonsEnabled: inst.buttons_enabled,
          limits: inst.limits,
          sentToday: inst.sent_today,
          queue: inst.queue_size,
          recentErrorRate: Number(inst.recent_error_rate),
          lastError: inst.last_error,
          firstConnectedAt: inst.first_connected_at,
          connectedSince: inst.connected_since,
          createdAt: inst.created_at,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // PATCH /admin/instances/:id
  router.patch('/instances/:id', async (req, res, next) => {
    try {
      const existing = await repo.getInstanceById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'INSTANCE_NOT_FOUND' });
        return;
      }
      const parsed = patchInstanceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }

      const mergedLimits = parsed.data.limits
        ? sanitizeLimits({ ...existing.limits, ...parsed.data.limits })
        : undefined;

      const updated = await repo.updateInstanceConfig(existing.id, {
        name: parsed.data.name,
        buttonsEnabled: parsed.data.buttonsEnabled,
        limits: mergedLimits,
      });

      res.json({
        id: updated!.id,
        name: updated!.name,
        status: updated!.status,
        buttonsEnabled: updated!.buttons_enabled,
        limits: updated!.limits,
      });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /admin/instances/:id
  router.delete('/instances/:id', async (req, res, next) => {
    try {
      queueCoordinator.stopWorker(req.params.id);
      const deleted = await manager.stopAndDeleteInstance(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: 'INSTANCE_NOT_FOUND' });
        return;
      }
      res.json({ deleted: true });
    } catch (err) {
      next(err);
    }
  });

  // POST /admin/instances/:id/pause
  router.post('/instances/:id/pause', async (req, res, next) => {
    try {
      const inst = await repo.getInstanceById(req.params.id);
      if (!inst) {
        res.status(404).json({ error: 'INSTANCE_NOT_FOUND' });
        return;
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Pausada manualmente';
      await manager.pauseInstance(inst.id, reason);
      res.json({ status: 'PAUSED' });
    } catch (err) {
      next(err);
    }
  });

  // POST /admin/instances/:id/resume
  router.post('/instances/:id/resume', async (req, res, next) => {
    try {
      const inst = await repo.getInstanceById(req.params.id);
      if (!inst) {
        res.status(404).json({ error: 'INSTANCE_NOT_FOUND' });
        return;
      }
      await manager.resumeInstance(inst.id);
      queueCoordinator.ensureWorker(inst.id);
      const updated = await repo.getInstanceById(inst.id);
      res.json({ status: updated?.status ?? 'CONNECTED' });
    } catch (err) {
      next(err);
    }
  });

  // GET /admin/metrics
  router.get('/metrics', async (_req, res, next) => {
    try {
      const metrics = await repo.getAdminMetrics();
      res.json({ instances: metrics });
    } catch (err) {
      next(err);
    }
  });

  // GET /admin/webhooks/failed
  router.get('/webhooks/failed', async (req, res, next) => {
    try {
      const instanceId = typeof req.query.instanceId === 'string' ? req.query.instanceId : undefined;
      const deliveries = await repo.listFailedWebhooks(instanceId);
      res.json({ deliveries });
    } catch (err) {
      next(err);
    }
  });

  // POST /admin/webhooks/:deliveryId/retry
  router.post('/webhooks/:deliveryId/retry', async (req, res, next) => {
    try {
      const retried = await repo.retryFailedWebhook(req.params.deliveryId);
      if (!retried) {
        res.status(404).json({ error: 'DELIVERY_NOT_FOUND_OR_NOT_FAILED' });
        return;
      }
      webhookDispatcher.wake();
      res.json({ queued: true, deliveryId: retried.id });
    } catch (err) {
      next(err);
    }
  });

  // GET /admin/daily-tests
  router.get('/daily-tests', async (_req, res, next) => {
    try {
      const runs = await repo.listDailyTestRuns(30);
      res.json({ runs });
    } catch (err) {
      next(err);
    }
  });

  // POST /admin/daily-tests/run
  router.post('/daily-tests/run', async (req, res, next) => {
    try {
      if (!dailyRobot) {
        res.status(501).json({ error: 'DAILY_ROBOT_NOT_CONFIGURED' });
        return;
      }
      const instanceId = typeof req.body?.instanceId === 'string' ? req.body.instanceId : undefined;
      const targetPhone = typeof req.body?.targetPhone === 'string' ? req.body.targetPhone : undefined;
      const run = await dailyRobot.runNow(instanceId, targetPhone);
      res.json({ run });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
