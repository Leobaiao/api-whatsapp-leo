import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { MultiWorkerCoordinator } from '../cluster/coordinator.js';
import { GatewayRepository } from '../db/repositories.js';
import { QueueCoordinator } from '../queue/worker.js';
import type { InstanceStatus, QueueMessageType, WebhookEventType } from '../types/domain.js';
import { InstanceManager } from '../wa/manager.js';

function mapAltStatus(status: InstanceStatus): 'disconnected' | 'connecting' | 'qr' | 'connected' {
  if (status === 'CONNECTED') return 'connected';
  if (status === 'QR_PENDING') return 'qr';
  if (status === 'RECONNECTING') return 'connecting';
  return 'disconnected';
}

function altError(res: Response, httpStatus: number, code: string, message: string): void {
  res.status(httpStatus).json({ error: { code, message } });
}

const phoneSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/\D/g, ''))
  .refine((v) => /^\d{10,15}$/.test(v), {
    message: 'Número de telefone inválido. Use DDI + DDD + número apenas com dígitos.',
  });

const textSchema = z.object({
  to: phoneSchema,
  text: z.string().min(1).max(4096),
  replyTo: z.string().min(1).max(128).optional(),
});

const mediaSchema = z.object({
  to: phoneSchema,
  type: z.enum(['image', 'audio', 'video', 'document']),
  url: z.string().min(1),
  caption: z.string().max(1024).optional(),
  fileName: z.string().max(255).optional(),
  replyTo: z.string().min(1).max(128).optional(),
});

const buttonsSchema = z.object({
  to: phoneSchema,
  text: z.string().min(1).max(4096),
  footer: z.string().max(120).optional(),
  buttons: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        text: z.string().min(1).max(60),
      })
    )
    .min(1)
    .max(3),
  replyTo: z.string().min(1).max(128).optional(),
});

const webhookSchema = z.object({
  url: z.string().url().nullable(),
  secret: z.string().min(8).max(128).optional(),
  events: z.array(z.string()).optional(),
});

export function createAltApiInstanceRouter(params: {
  repo: GatewayRepository;
  manager: InstanceManager;
  queueCoordinator: QueueCoordinator;
  multiWorker?: MultiWorkerCoordinator;
}): Router {
  const { repo, manager, queueCoordinator, multiWorker } = params;
  const router = Router();

  const runOnOwner = async <T extends Record<string, unknown>>(
    instanceId: string,
    command: string,
    payload: Record<string, unknown>,
    localFn: () => Promise<T>
  ): Promise<T> => {
    if (multiWorker) {
      return multiWorker.runOnInstanceOwner(instanceId, command, payload, localFn);
    }
    return localFn();
  };

  // POST /instance/connect
  router.post('/connect', async (req, res, next) => {
    try {
      const inst = req.instance!;
      if (inst.status === 'CONNECTED') {
        res.json({ status: 'connected', qrCode: null, expiresAt: null });
        return;
      }

      const result = await runOnOwner(inst.id, 'getQrCode', {}, () => manager.getQrCode(inst.id));
      const snap = manager.getCachedQrSnapshot(inst.id);
      const mapped = mapAltStatus(result.status as InstanceStatus);

      res.json({
        status: mapped,
        qrCode: result.image ?? snap.qrImageBase64 ?? null,
        expiresAt: snap.expiresAt,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /instance/status
  router.get('/status', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const snap = manager.getCachedQrSnapshot(inst.id);
      const mapped = mapAltStatus(inst.status);

      res.json({
        status: mapped,
        qrCode: mapped === 'qr' ? snap.qrImageBase64 : null,
        phone: inst.phone,
        profileName: mapped === 'connected' ? manager.getProfileName(inst.id) : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /instance/logout
  router.post('/logout', async (req, res, next) => {
    try {
      const inst = req.instance!;
      await runOnOwner(inst.id, 'disconnect', {}, async () => {
        await manager.disconnectInstance(inst.id);
        return { disconnected: true };
      });
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  // GET /instance/webhook
  router.get('/webhook', (req, res) => {
    const inst = req.instance!;
    res.json({
      url: inst.webhook_url,
      events: inst.webhook_events ?? [],
    });
  });

  // PUT /instance/webhook
  router.put('/webhook', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const parsed = webhookSchema.safeParse(req.body);
      if (!parsed.success) {
        altError(res, 400, 'INVALID_NUMBER', 'Dados de webhook inválidos.');
        return;
      }

      const updated = await repo.updateInstanceWebhook(inst.id, {
        url: parsed.data.url,
        secret: parsed.data.secret,
        events: parsed.data.events as WebhookEventType[] | undefined,
      });

      res.json({
        url: updated?.webhook_url ?? null,
        events: updated?.webhook_events ?? [],
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function createAltApiMessagesRouter(params: {
  repo: GatewayRepository;
  queueCoordinator: QueueCoordinator;
}): Router {
  const { repo, queueCoordinator } = params;
  const router = Router();

  async function dispatchAndAwait(
    res: Response,
    instId: string,
    instStatus: InstanceStatus,
    phone: string,
    type: QueueMessageType,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (instStatus !== 'CONNECTED') {
      altError(
        res,
        409,
        'INSTANCE_NOT_CONNECTED',
        'WhatsApp desconectado. Leia o QR Code novamente.'
      );
      return;
    }

    if (typeof repo.isOptedOut === 'function') {
      const optedOut = await repo.isOptedOut(instId, phone);
      if (optedOut) {
        const canReply = await repo.hasInboundInLast24h(instId, phone);
        if (!canReply) {
          altError(
            res,
            403,
            'RATE_LIMITED',
            'Contato solicitou descadastro (SAIR) e não interagiu nas últimas 24 horas.'
          );
          return;
        }
      }
    }

    const jobId = crypto.randomUUID();
    const waitPromise = queueCoordinator.waitForJob(jobId, 25_000);

    await repo.enqueueMessage({
      id: jobId,
      instanceId: instId,
      phone,
      type,
      payload,
    });
    queueCoordinator.ensureWorker(instId);

    try {
      const result = await waitPromise;
      if (result.status === 'SENT' && result.waMessageId) {
        res.status(200).json({
          messageId: result.waMessageId,
          ...(result.viaFallback !== undefined ? { fallback: result.viaFallback } : {}),
        });
        return;
      }

      const errMsg = result.error ?? 'Falha ao enviar mensagem.';
      if (errMsg === 'NUMBER_NOT_ON_WHATSAPP') {
        altError(res, 400, 'NUMBER_NOT_ON_WHATSAPP', 'Este número não possui WhatsApp ativo.');
        return;
      }
      if (errMsg.includes('mídia') || errMsg.includes('HTTP')) {
        altError(res, 400, 'MEDIA_DOWNLOAD_FAILED', 'Não foi possível baixar a mídia informada.');
        return;
      }
      altError(res, 502, 'INTERNAL', errMsg);
    } catch {
      altError(
        res,
        504,
        'RATE_LIMITED',
        'Mensagem enfileirada com atraso de fila. Tente novamente em instantes.'
      );
    }
  }

  // POST /messages/text
  router.post('/text', async (req, res, next) => {
    try {
      const parsed = textSchema.safeParse(req.body);
      if (!parsed.success) {
        altError(res, 400, 'INVALID_NUMBER', parsed.error.issues[0]?.message ?? 'Dados inválidos.');
        return;
      }
      await dispatchAndAwait(res, req.instance!.id, req.instance!.status, parsed.data.to, 'text', {
        message: parsed.data.text,
        quotedMessageId: parsed.data.replyTo,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /messages/media
  router.post('/media', async (req, res, next) => {
    try {
      const parsed = mediaSchema.safeParse(req.body);
      if (!parsed.success) {
        altError(res, 400, 'INVALID_NUMBER', parsed.error.issues[0]?.message ?? 'Dados inválidos.');
        return;
      }
      const { to, type, url, caption, fileName, replyTo } = parsed.data;
      const payload: Record<string, unknown> = {
        [type]: url,
        ...(caption ? { caption } : {}),
        ...(type === 'document' ? { fileName: fileName ?? 'arquivo' } : {}),
        ...(type === 'audio' ? { ptt: true } : {}),
        ...(replyTo ? { quotedMessageId: replyTo } : {}),
      };
      await dispatchAndAwait(res, req.instance!.id, req.instance!.status, to, type, payload);
    } catch (err) {
      next(err);
    }
  });

  // POST /messages/buttons
  router.post('/buttons', async (req, res, next) => {
    try {
      const parsed = buttonsSchema.safeParse(req.body);
      if (!parsed.success) {
        altError(res, 400, 'INVALID_NUMBER', parsed.error.issues[0]?.message ?? 'Dados inválidos.');
        return;
      }
      const { to, text, footer, buttons, replyTo } = parsed.data;
      await dispatchAndAwait(
        res,
        req.instance!.id,
        req.instance!.status,
        to,
        'button_list',
        {
          message: text,
          footer,
          buttonList: {
            buttons: buttons.map((b) => ({ id: b.id, label: b.text })),
          },
          fallback: 'auto',
          quotedMessageId: replyTo,
        }
      );
    } catch (err) {
      next(err);
    }
  });

  return router;
}
