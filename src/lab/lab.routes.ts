import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { verifyHmacSha256 } from '../db/crypto.js';
import { GatewayRepository } from '../db/repositories.js';
import { requireAdminToken } from '../http/middlewares.js';
import { QueueCoordinator } from '../queue/worker.js';
import { InstanceManager } from '../wa/manager.js';

export interface LabCapturedEvent {
  receivedAt: string;
  event: string;
  deliveryId: string;
  signatureHeader: string;
  signatureValid: boolean | null;
  instanceId: string | null;
  payload: unknown;
}

export function createLabRouter(params: {
  repo: GatewayRepository;
  manager: InstanceManager;
  queueCoordinator: QueueCoordinator;
}): Router {
  const { repo, manager, queueCoordinator } = params;
  const router = Router();
  const bus = new EventEmitter();
  const recentEvents: LabCapturedEvent[] = [];

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const resolveLabHtml = (fileName: string) =>
    [
      path.join(__dirname, 'public', fileName),
      path.join(process.cwd(), 'src', 'lab', 'public', fileName),
      path.join(process.cwd(), 'dist', 'lab', 'public', fileName),
    ].find((p) => fs.existsSync(p));

  const htmlPath = resolveLabHtml('index.html');
  const altdeskTestsHtmlPath = resolveLabHtml('altdesk-tests.html');

  // GET /lab -> página HTML interna (chamadas de dados exigem Admin-Token)
  router.get('/', (_req, res) => {
    if (!htmlPath) {
      res.status(500).send('Lab HTML não encontrado');
      return;
    }
    res.sendFile(htmlPath);
  });

  // GET /lab/altdesk-tests -> roteiro separado de testes manuais AltDesk (UC-01 a UC-28)
  router.get('/altdesk-tests', (_req, res) => {
    if (!altdeskTestsHtmlPath) {
      res.status(500).send('Página de testes AltDesk não encontrada');
      return;
    }
    res.sendFile(altdeskTestsHtmlPath);
  });

  // POST /lab/webhook-receiver -> receptor de webhooks para testes locais/UI
  router.post('/webhook-receiver', async (req, res) => {
    const event = req.header('X-Gateway-Event') ?? 'unknown';
    const deliveryId = req.header('X-Gateway-Delivery') ?? '';
    const sigHeader = req.header('X-Gateway-Signature') ?? '';
    const hexSig = sigHeader.startsWith('sha256=') ? sigHeader.slice(7) : sigHeader;
    const rawBody = JSON.stringify(req.body ?? {});

    let signatureValid: boolean | null = null;
    let matchedInstanceId: string | null =
      typeof req.query.instanceId === 'string' ? req.query.instanceId : null;

    if (hexSig) {
      if (matchedInstanceId) {
        const inst = await repo.getInstanceById(matchedInstanceId);
        if (inst?.webhook_secret) {
          signatureValid = verifyHmacSha256(inst.webhook_secret, rawBody, hexSig);
        }
      } else {
        const instances = await repo.listInstancesWithStats();
        for (const inst of instances) {
          if (inst.webhook_secret && verifyHmacSha256(inst.webhook_secret, rawBody, hexSig)) {
            signatureValid = true;
            matchedInstanceId = inst.id;
            break;
          }
        }
        if (signatureValid === null && instances.some((i) => i.webhook_secret)) {
          signatureValid = false;
        }
      }
    }

    const captured: LabCapturedEvent = {
      receivedAt: new Date().toISOString(),
      event,
      deliveryId,
      signatureHeader: sigHeader,
      signatureValid,
      instanceId: matchedInstanceId,
      payload: req.body,
    };

    recentEvents.unshift(captured);
    if (recentEvents.length > 200) recentEvents.pop();
    bus.emit('webhook', captured);

    res.status(200).json({ received: true, deliveryId });
  });

  // Stream SSE protegido por Admin-Token
  router.get('/events', requireAdminToken, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(`data: ${JSON.stringify({ type: 'history', events: recentEvents })}\n\n`);

    const onWebhook = (evt: LabCapturedEvent) => {
      res.write(`data: ${JSON.stringify({ type: 'event', event: evt })}\n\n`);
    };

    bus.on('webhook', onWebhook);
    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 20_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      bus.off('webhook', onWebhook);
    });
  });

  // Endpoints auxiliares protegidos pelo Admin-Token para o painel /lab operar QR e envio
  router.get('/instances/:id/qr', requireAdminToken, async (req, res, next) => {
    try {
      const qr = await manager.getQrCode(req.params.id);
      res.json(qr);
    } catch (err) {
      next(err);
    }
  });

  router.post('/instances/:id/pairing-code', requireAdminToken, async (req, res, next) => {
    try {
      const phone = String(req.body?.phone ?? '');
      const code = await manager.getPairingCode(req.params.id, phone);
      res.json({ code });
    } catch (err) {
      next(err);
    }
  });

  router.post('/instances/:id/restart', requireAdminToken, async (req, res, next) => {
    try {
      await manager.restartInstance(req.params.id);
      queueCoordinator.ensureWorker(req.params.id);
      res.json({ restarted: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/instances/:id/disconnect', requireAdminToken, async (req, res, next) => {
    try {
      await manager.disconnectInstance(req.params.id);
      res.json({ disconnected: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
