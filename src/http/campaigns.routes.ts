import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { z } from 'zod';
import { normalizeCampaignPhone, renderCampaignTemplate } from '../campaigns/template.js';
import { GatewayRepository } from '../db/repositories.js';
import { CampaignDispatcherJob } from '../jobs/campaigns.js';
import { getWarmupFactor } from '../queue/limits.js';
import { QueueCoordinator } from '../queue/worker.js';
import type { CampaignRecipientStatus, CampaignWithStats } from '../types/domain.js';
import { saveInboundMedia } from '../wa/media.js';

const recipientInputSchema = z.object({
  phone: z.string().min(6),
  name: z.string().max(150).nullable().optional(),
  variables: z.record(z.string(), z.string()).optional(),
});

const buttonSchema = z.object({
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(500),
});

const createCampaignSchema = z.object({
  instanceId: z.string().uuid(),
  name: z.string().trim().min(1).max(150),
  messageType: z.enum(['text', 'image', 'document', 'video', 'audio', 'buttons']).default('text'),
  templateText: z.string().max(4096).default(''),
  mediaUrl: z.string().url().nullable().optional(),
  mediaMime: z.string().max(120).nullable().optional(),
  mediaFilename: z.string().max(255).nullable().optional(),
  buttons: z.array(buttonSchema).max(3).default([]),
  minDelaySec: z.number().int().min(1).max(600).default(5),
  maxDelaySec: z.number().int().min(1).max(600).default(15),
  scheduledAt: z.string().datetime().nullable().optional(),
  windowStart: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  windowEnd: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  timezone: z.string().min(1).max(64).default('America/Sao_Paulo'),
  respectOptOut: z.boolean().default(true),
  startNow: z.boolean().default(false),
  recipients: z.array(recipientInputSchema).min(1).max(10000),
});

const uploadMediaSchema = z.object({
  instanceId: z.string().uuid(),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(120),
  base64: z.string().min(4),
});

const previewSchema = z.object({
  templateText: z.string().max(4096),
  phone: z.string().default('5511999999999'),
  name: z.string().optional(),
  variables: z.record(z.string(), z.string()).optional(),
});

function csvEscape(val: string | null | undefined): string {
  const s = String(val ?? '');
  if (/[",\n\r;]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function createCampaignUiRouter(): Router {
  const router = Router();
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const htmlPath = [
    path.join(__dirname, '..', 'campaigns', 'public', 'index.html'),
    path.join(process.cwd(), 'src', 'campaigns', 'public', 'index.html'),
    path.join(process.cwd(), 'dist', 'campaigns', 'public', 'index.html'),
  ].find((p) => fs.existsSync(p));

  router.get('/', (_req, res) => {
    if (!htmlPath) {
      res.status(500).send('Interface de campanhas não encontrada');
      return;
    }
    res.sendFile(htmlPath);
  });

  return router;
}

export function createCampaignsAdminRouter(params: {
  repo: GatewayRepository;
  campaignJob?: CampaignDispatcherJob;
  queueCoordinator?: QueueCoordinator;
}): Router {
  const { repo, campaignJob, queueCoordinator } = params;
  const router = Router();

  const enrichCampaign = (c: CampaignWithStats) => ({
    ...c,
    instanceWarmupFactor: getWarmupFactor(c.instance_first_connected_at),
    instanceThrottle: queueCoordinator?.getThrottleState(c.instance_id) ?? null,
  });

  router.get('/', async (_req, res, next) => {
    try {
      const campaigns = await repo.listCampaigns();
      res.json({ campaigns: campaigns.map(enrichCampaign) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/preview', (req, res) => {
    const parsed = previewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      return;
    }
    const rendered = renderCampaignTemplate(parsed.data.templateText, {
      phone: parsed.data.phone,
      name: parsed.data.name,
      variables: parsed.data.variables,
    });
    res.json({ rendered });
  });

  router.post('/media', async (req, res, next) => {
    try {
      const parsed = uploadMediaSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }

      const rawBase64 = parsed.data.base64.includes(',')
        ? parsed.data.base64.split(',').slice(1).join(',')
        : parsed.data.base64;
      const buffer = Buffer.from(rawBase64, 'base64');
      if (!buffer.byteLength) {
        res.status(400).json({ error: 'EMPTY_MEDIA_FILE' });
        return;
      }

      const saved = await saveInboundMedia({
        instanceId: parsed.data.instanceId,
        buffer,
        mimeType: parsed.data.mimeType,
        fileName: parsed.data.fileName,
        permanentPublic: true,
      });

      await repo.recordUploadedMedia({
        id: saved.mediaId,
        instanceId: parsed.data.instanceId,
        mediaPath: saved.filePath,
        mediaStorage: saved.storage,
        mediaMime: saved.mimeType,
        mediaFilename: saved.fileName,
        mediaSize: saved.size,
      });

      res.status(201).json({
        url: saved.url,
        mimeType: saved.mimeType,
        fileName: saved.fileName,
        size: saved.size,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const parsed = createCampaignSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
        return;
      }

      const data = parsed.data;
      const instance = await repo.getInstanceById(data.instanceId);
      if (!instance) {
        res.status(404).json({ error: 'INSTANCE_NOT_FOUND' });
        return;
      }

      if (data.messageType === 'text' && !data.templateText.trim() && data.buttons.length === 0) {
        res.status(400).json({ error: 'TEMPLATE_TEXT_REQUIRED' });
        return;
      }
      if (data.messageType === 'buttons' && data.buttons.length === 0) {
        res.status(400).json({ error: 'BUTTONS_REQUIRED' });
        return;
      }
      if (['image', 'document', 'video', 'audio'].includes(data.messageType) && !data.mediaUrl) {
        res.status(400).json({ error: 'MEDIA_URL_REQUIRED' });
        return;
      }

      const seen = new Set<string>();
      const normalizedRecipients: Array<{ phone: string; name?: string | null; variables?: Record<string, string> }> = [];
      let invalidCount = 0;

      for (const rec of data.recipients) {
        const phone = normalizeCampaignPhone(rec.phone);
        if (!phone) {
          invalidCount++;
          continue;
        }
        if (seen.has(phone)) continue;
        seen.add(phone);
        normalizedRecipients.push({
          phone,
          name: rec.name ?? null,
          variables: rec.variables ?? {},
        });
      }

      if (!normalizedRecipients.length) {
        res.status(400).json({ error: 'NO_VALID_RECIPIENTS', invalidCount });
        return;
      }

      const scheduledDate = data.scheduledAt ? new Date(data.scheduledAt) : null;
      let initialStatus: 'DRAFT' | 'SCHEDULED' | 'RUNNING' = 'DRAFT';
      if (scheduledDate && scheduledDate.getTime() > Date.now()) {
        initialStatus = 'SCHEDULED';
      } else if (data.startNow) {
        initialStatus = 'RUNNING';
      }

      const minDelaySec = data.minDelaySec;
      const maxDelaySec = Math.max(minDelaySec, data.maxDelaySec);

      const campaign = await repo.createCampaign({
        id: crypto.randomUUID(),
        instanceId: data.instanceId,
        name: data.name,
        status: initialStatus,
        messageType: data.messageType,
        templateText: data.templateText,
        mediaUrl: data.mediaUrl ?? null,
        mediaMime: data.mediaMime ?? null,
        mediaFilename: data.mediaFilename ?? null,
        buttons: data.buttons,
        minDelaySec,
        maxDelaySec,
        scheduledAt: scheduledDate,
        windowStart: data.windowStart ?? null,
        windowEnd: data.windowEnd ?? null,
        timezone: data.timezone,
        respectOptOut: data.respectOptOut,
        recipients: normalizedRecipients,
      });

      if (initialStatus === 'RUNNING') {
        campaignJob?.triggerNow();
      }

      res.status(201).json({ campaign, skippedInvalid: invalidCount });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const campaign = await repo.getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'CAMPAIGN_NOT_FOUND' });
        return;
      }
      const statusFilter =
        typeof req.query.status === 'string' && req.query.status !== 'ALL'
          ? (req.query.status as CampaignRecipientStatus)
          : undefined;
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 200;
      const recipients = await repo.listCampaignRecipients(campaign.id, { status: statusFilter, limit });
      res.json({ campaign: enrichCampaign(campaign), recipients });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/start', async (req, res, next) => {
    try {
      const campaign = await repo.getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'CAMPAIGN_NOT_FOUND' });
        return;
      }
      if (campaign.status === 'COMPLETED' || campaign.status === 'CANCELLED') {
        res.status(409).json({ error: 'CAMPAIGN_ALREADY_FINISHED' });
        return;
      }
      await repo.updateCampaignStatus(campaign.id, 'RUNNING', null);
      campaignJob?.triggerNow();
      const updated = await repo.getCampaignById(campaign.id);
      res.json({ campaign: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/pause', async (req, res, next) => {
    try {
      const campaign = await repo.getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'CAMPAIGN_NOT_FOUND' });
        return;
      }
      if (campaign.status !== 'RUNNING' && campaign.status !== 'SCHEDULED') {
        res.status(409).json({ error: 'CAMPAIGN_NOT_PAUSABLE' });
        return;
      }
      await repo.updateCampaignStatus(campaign.id, 'PAUSED', 'Pausada manualmente');
      const updated = await repo.getCampaignById(campaign.id);
      res.json({ campaign: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/cancel', async (req, res, next) => {
    try {
      const campaign = await repo.getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'CAMPAIGN_NOT_FOUND' });
        return;
      }
      await repo.cancelCampaign(campaign.id);
      const updated = await repo.getCampaignById(campaign.id);
      res.json({ campaign: updated });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const campaign = await repo.getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'CAMPAIGN_NOT_FOUND' });
        return;
      }
      if (campaign.status === 'RUNNING') {
        await repo.cancelCampaign(campaign.id);
      }
      await repo.deleteCampaign(campaign.id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/export.csv', async (req, res, next) => {
    try {
      const campaign = await repo.getCampaignById(req.params.id);
      if (!campaign) {
        res.status(404).json({ error: 'CAMPAIGN_NOT_FOUND' });
        return;
      }
      const recipients = await repo.listCampaignRecipients(campaign.id, { limit: 5000 });
      const header = ['phone', 'name', 'status', 'sent_at', 'delivered_at', 'read_at', 'error_message', 'rendered_text'].join(';');
      const rows = recipients.map((r) =>
        [
          csvEscape(r.phone),
          csvEscape(r.name),
          csvEscape(r.status),
          csvEscape(r.sent_at ? new Date(r.sent_at).toISOString() : ''),
          csvEscape(r.delivered_at ? new Date(r.delivered_at).toISOString() : ''),
          csvEscape(r.read_at ? new Date(r.read_at).toISOString() : ''),
          csvEscape(r.error_message),
          csvEscape(r.rendered_text),
        ].join(';')
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="campanha-${campaign.id.slice(0, 8)}.csv"`);
      res.send('\uFEFF' + [header, ...rows].join('\n'));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
