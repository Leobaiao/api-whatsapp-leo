import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { MultiWorkerCoordinator } from '../cluster/coordinator.js';
import { generateToken, hashToken } from '../db/crypto.js';
import { GatewayRepository } from '../db/repositories.js';
import { QueueCoordinator } from '../queue/worker.js';
import type { QueueMessageType, WebhookEventType } from '../types/domain.js';
import { InstanceManager } from '../wa/manager.js';
import { deleteStoredMediaFiles } from '../wa/media.js';

const phoneSchema = z
  .string()
  .trim()
  .refine((v) => v.endsWith('@g.us') || /^\d{10,15}$/.test(v.replace(/\D/g, '')), {
    message: 'Telefone inválido (esperado DDI+DDD+Número apenas dígitos ou id @g.us)',
  })
  .transform((v) => (v.endsWith('@g.us') ? v : v.replace(/\D/g, '')));

const baseSendSchema = z.object({
  phone: phoneSchema,
  delayMessage: z.coerce.number().int().min(1).max(15).optional(),
  messageId: z.string().min(1).max(128).optional(),
  clientRef: z.string().max(100).optional(),
});

const fallbackSchema = z.enum(['auto', 'always', 'never']).default('auto');

const sendTextSchema = baseSendSchema.extend({
  message: z.string().min(1).max(4096),
});

const sendImageSchema = baseSendSchema.extend({
  image: z.string().min(1),
  caption: z.string().max(1024).optional(),
});

const sendDocumentSchema = baseSendSchema.extend({
  document: z.string().min(1),
  fileName: z.string().min(1).max(255),
  caption: z.string().max(1024).optional(),
});

const sendAudioSchema = baseSendSchema.extend({
  audio: z.string().min(1),
  ptt: z.boolean().optional().default(true),
});

const sendVideoSchema = baseSendSchema.extend({
  video: z.string().min(1),
  caption: z.string().max(1024).optional(),
});

const sendLocationSchema = baseSendSchema.extend({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  title: z.string().max(255).optional(),
  address: z.string().max(500).optional(),
});

const sendContactSchema = baseSendSchema.extend({
  name: z.string().min(1).max(120),
  contactPhone: phoneSchema,
});

const sendReactionSchema = z.object({
  phone: phoneSchema,
  messageId: z.string().min(1).max(128),
  reaction: z.string().max(16),
  delayMessage: z.coerce.number().int().min(1).max(15).optional(),
  clientRef: z.string().max(100).optional(),
});

const sendButtonListSchema = baseSendSchema.extend({
  message: z.string().min(1).max(4096),
  footer: z.string().max(120).optional(),
  buttonList: z.object({
    buttons: z
      .array(
        z.object({
          id: z.string().min(1).max(100),
          label: z.string().min(1).max(60),
        })
      )
      .min(1)
      .max(3),
  }),
  fallback: fallbackSchema,
});

const sendButtonActionsSchema = baseSendSchema.extend({
  message: z.string().min(1).max(4096),
  footer: z.string().max(120).optional(),
  buttonActions: z
    .array(
      z.object({
        type: z.enum(['URL', 'CALL', 'COPY']),
        label: z.string().min(1).max(60),
        url: z.string().url().optional(),
        phone: z.string().min(6).max(30).optional(),
        code: z.string().min(1).max(255).optional(),
      })
    )
    .min(1)
    .max(3),
  fallback: fallbackSchema,
});

const sendOptionListSchema = baseSendSchema.extend({
  message: z.string().min(1).max(4096),
  footer: z.string().max(120).optional(),
  buttonLabel: z.string().min(1).max(40).default('Ver opções'),
  optionList: z.object({
    title: z.string().min(1).max(80),
    sections: z
      .array(
        z.object({
          title: z.string().min(1).max(80),
          rows: z
            .array(
              z.object({
                id: z.string().min(1).max(100),
                title: z.string().min(1).max(80),
                description: z.string().max(160).optional(),
              })
            )
            .min(1)
            .max(10),
        })
      )
      .min(1)
      .max(10),
  }),
  fallback: fallbackSchema,
});

const readMessageSchema = z.object({
  phone: phoneSchema,
  messageId: z.string().min(1).max(128),
});

const webhookUpdateSchema = z.object({
  url: z.string().url().nullable(),
  secret: z.string().min(8).max(128).optional(),
  events: z
    .array(
      z.enum([
        'message.received',
        'button.reply',
        'message.sent',
        'message.status',
        'instance.status',
        'queue.throttled',
        'contact.opted_out',
      ])
    )
    .optional(),
});

export function createInstanceRouter(params: {
  repo: GatewayRepository;
  manager: InstanceManager;
  queueCoordinator: QueueCoordinator;
  multiWorker?: MultiWorkerCoordinator;
}): Router {
  const { repo, manager, queueCoordinator, multiWorker } = params;
  const router = Router({ mergeParams: true });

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

  // GET /status
  router.get('/status', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const queue = await repo.countPendingQueue(inst.id);
      res.json({
        status: inst.status,
        connected: inst.status === 'CONNECTED',
        phone: inst.phone,
        since: inst.connected_since,
        queue,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /qr-code
  router.get('/qr-code', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const result = await runOnOwner(inst.id, 'getQrCode', {}, () => manager.getQrCode(inst.id));
      res.json({ qr: result.qr, status: result.status });
    } catch (err) {
      next(err);
    }
  });

  // GET /qr-code/image
  router.get('/qr-code/image', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const result = await runOnOwner(inst.id, 'getQrCode', {}, () => manager.getQrCode(inst.id));
      if (
        result.image &&
        (req.query.format === 'png' || req.header('accept')?.includes('image/png'))
      ) {
        const base64 = String(result.image).replace(/^data:image\/png;base64,/, '');
        res.setHeader('Content-Type', 'image/png');
        res.send(Buffer.from(base64, 'base64'));
        return;
      }
      res.json({ value: result.image, image: result.image, status: result.status });
    } catch (err) {
      next(err);
    }
  });

  // GET /phone-code/:telefone
  router.get('/phone-code/:telefone', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const out = await runOnOwner(
        inst.id,
        'getPairingCode',
        { phone: req.params.telefone },
        async () => ({ code: await manager.getPairingCode(inst.id, req.params.telefone) })
      );
      res.json({ code: out.code, status: 'QR_PENDING' });
    } catch (err) {
      next(err);
    }
  });

  // POST /restart
  router.post('/restart', async (req, res, next) => {
    try {
      const inst = req.instance!;
      await runOnOwner(inst.id, 'restart', {}, async () => {
        await manager.restartInstance(inst.id);
        queueCoordinator.ensureWorker(inst.id);
        return { restarted: true };
      });
      res.json({ restarted: true });
    } catch (err) {
      next(err);
    }
  });

  // POST /disconnect
  router.post('/disconnect', async (req, res, next) => {
    try {
      const inst = req.instance!;
      await runOnOwner(inst.id, 'disconnect', {}, async () => {
        await manager.disconnectInstance(inst.id);
        return { disconnected: true };
      });
      res.json({ disconnected: true, status: 'LOGGED_OUT' });
    } catch (err) {
      next(err);
    }
  });

  // POST /rotate-token
  router.post('/rotate-token', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const newToken = generateToken(32);
      await repo.rotateInstanceToken(inst.id, hashToken(newToken));
      res.json({ token: newToken });
    } catch (err) {
      next(err);
    }
  });

  // PUT /webhook
  router.put('/webhook', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const parsed = webhookUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const updated = await repo.updateInstanceWebhook(inst.id, {
        url: parsed.data.url,
        secret: parsed.data.secret,
        events: parsed.data.events as WebhookEventType[] | undefined,
      });
      res.json({
        updated: true,
        url: updated?.webhook_url ?? null,
        events: updated?.webhook_events ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /queue
  router.get('/queue', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const items = await repo.listPendingQueue(inst.id);
      res.json({ count: items.length, items });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /queue
  router.delete('/queue', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const cleared = await repo.clearPendingQueue(inst.id);
      res.json({ cleared });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /contacts/:telefone (LGPD §11)
  router.delete('/contacts/:telefone', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const phone = req.params.telefone.endsWith('@g.us')
        ? req.params.telefone
        : req.params.telefone.replace(/\D/g, '');
      const { deletedMessages, mediaItems } = await repo.deleteContactData(inst.id, phone);
      await deleteStoredMediaFiles(mediaItems);
      res.json({ deleted: true, deletedMessages, deletedMedia: mediaItems.length });
    } catch (err) {
      next(err);
    }
  });

  // Helper comum para enfileiramento de mensagens (inclui checagem de descadastro UC-16)
  const enqueueSend = async (
    req: Request,
    res: Response,
    type: QueueMessageType,
    phone: string,
    payload: Record<string, unknown>,
    delayMessage?: number,
    clientRef?: string
  ) => {
    const inst = req.instance!;
    if (inst.status === 'LOGGED_OUT' || inst.status === 'BANNED') {
      res.status(409).json({ error: 'INSTANCE_NOT_CONNECTED', status: inst.status });
      return;
    }

    // Verifica descadastro (UC-16): bloqueia se pediu SAIR e não escreveu depois nas últimas 24h
    if (typeof repo.isOptedOut === 'function') {
      const optedOut = await repo.isOptedOut(inst.id, phone);
      if (optedOut) {
        const canReply = await repo.hasInboundInLast24h(inst.id, phone);
        if (!canReply) {
          res.status(403).json({ error: 'OPTED_OUT' });
          return;
        }
      }
    }

    const zaapId = crypto.randomUUID();
    await repo.enqueueMessage({
      id: zaapId,
      instanceId: inst.id,
      phone,
      type,
      payload,
      clientRef: clientRef ?? null,
      delaySeconds: delayMessage,
    });
    queueCoordinator.ensureWorker(inst.id);

    res.status(202).json({ zaapId, queued: true });
  };

  // POST /send-text
  router.post('/send-text', async (req, res, next) => {
    try {
      const parsed = sendTextSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, message, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'text',
        phone,
        { message, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-image
  router.post('/send-image', async (req, res, next) => {
    try {
      const parsed = sendImageSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, image, caption, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'image',
        phone,
        { image, caption, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-document
  router.post('/send-document', async (req, res, next) => {
    try {
      const parsed = sendDocumentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, document, fileName, caption, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'document',
        phone,
        { document, fileName, caption, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-audio
  router.post('/send-audio', async (req, res, next) => {
    try {
      const parsed = sendAudioSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, audio, ptt, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'audio',
        phone,
        { audio, ptt, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-video
  router.post('/send-video', async (req, res, next) => {
    try {
      const parsed = sendVideoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, video, caption, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'video',
        phone,
        { video, caption, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-location
  router.post('/send-location', async (req, res, next) => {
    try {
      const parsed = sendLocationSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, lat, lng, title, address, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'location',
        phone,
        { lat, lng, title, address, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-contact
  router.post('/send-contact', async (req, res, next) => {
    try {
      const parsed = sendContactSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, name, contactPhone, delayMessage, messageId, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'contact',
        phone,
        { name, contactPhone, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-reaction
  router.post('/send-reaction', async (req, res, next) => {
    try {
      const parsed = sendReactionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, messageId, reaction, delayMessage, clientRef } = parsed.data;
      await enqueueSend(
        req,
        res,
        'reaction',
        phone,
        { messageId, reaction },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-button-list
  router.post('/send-button-list', async (req, res, next) => {
    try {
      const parsed = sendButtonListSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, message, footer, buttonList, fallback, delayMessage, messageId, clientRef } =
        parsed.data;
      await enqueueSend(
        req,
        res,
        'button_list',
        phone,
        { message, footer, buttonList, fallback, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-button-actions
  router.post('/send-button-actions', async (req, res, next) => {
    try {
      const parsed = sendButtonActionsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const { phone, message, footer, buttonActions, fallback, delayMessage, messageId, clientRef } =
        parsed.data;
      await enqueueSend(
        req,
        res,
        'button_actions',
        phone,
        { message, footer, buttonActions, fallback, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /send-option-list
  router.post('/send-option-list', async (req, res, next) => {
    try {
      const parsed = sendOptionListSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      const {
        phone,
        message,
        footer,
        buttonLabel,
        optionList,
        fallback,
        delayMessage,
        messageId,
        clientRef,
      } = parsed.data;
      await enqueueSend(
        req,
        res,
        'option_list',
        phone,
        { message, footer, buttonLabel, optionList, fallback, quotedMessageId: messageId },
        delayMessage,
        clientRef
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /read-message
  router.post('/read-message', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const parsed = readMessageSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }
      await runOnOwner(
        inst.id,
        'readMessage',
        { phone: parsed.data.phone, messageId: parsed.data.messageId },
        async () => {
          await manager.markMessageAsRead(inst.id, parsed.data.phone, parsed.data.messageId);
          return { read: true };
        }
      );
      res.json({ read: true });
    } catch (err) {
      next(err);
    }
  });

  // GET /contacts/:telefone/exists
  router.get('/contacts/:telefone/exists', async (req, res, next) => {
    try {
      const inst = req.instance!;
      const digits = req.params.telefone.replace(/\D/g, '');
      if (digits.length < 10) {
        res.status(400).json({ error: 'INVALID_PHONE' });
        return;
      }
      const result = await runOnOwner(inst.id, 'checkPhoneExists', { phone: digits }, () =>
        manager.checkPhoneExists(inst.id, digits)
      );
      res.json({ phone: digits, exists: result.exists });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
