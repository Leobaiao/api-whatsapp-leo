import crypto from 'node:crypto';
import { isWithinSendingWindow, renderCampaignTemplate } from '../campaigns/template.js';
import { GatewayRepository } from '../db/repositories.js';
import { randomInt } from '../queue/limits.js';
import { QueueCoordinator } from '../queue/worker.js';
import type { CampaignRecipientRecord, CampaignRecord, QueueMessageType } from '../types/domain.js';
import { logger } from '../utils/logger.js';

export class CampaignDispatcherJob {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly repo: GatewayRepository,
    private readonly queueCoordinator: QueueCoordinator
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 3_000);
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  triggerNow(): void {
    void this.tick();
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.repo.syncCampaignRecipientsFromQueue();
      await this.repo.promoteDueScheduledCampaigns();

      const campaigns = await this.repo.listRunnableCampaigns();
      for (const campaign of campaigns) {
        await this.processCampaign(campaign);
      }
    } catch (err) {
      logger.error({ err }, 'Erro no ciclo do CampaignDispatcherJob');
    } finally {
      this.ticking = false;
    }
  }

  private buildQueueJobSpec(
    campaign: CampaignRecord,
    recipient: CampaignRecipientRecord,
    renderedText: string
  ): { type: QueueMessageType; payload: Record<string, unknown> } {
    if (campaign.buttons && campaign.buttons.length > 0) {
      const renderedButtons = campaign.buttons.map((b) => ({
        label: renderCampaignTemplate(b.label, recipient),
        value: renderCampaignTemplate(b.value, recipient),
      }));

      const hasUrl = renderedButtons.some((b) => /^https?:\/\//i.test(b.value));
      if (!hasUrl) {
        return {
          type: 'button_list',
          payload: {
            message: renderedText || ' ',
            ...(campaign.media_url ? { headerImageUrl: campaign.media_url } : {}),
            buttonList: {
              buttons: renderedButtons.map((b, idx) => ({
                id: b.value || `btn_${idx + 1}`,
                label: b.label,
              })),
            },
            fallback: 'auto',
          },
        };
      }

      return {
        type: 'button_actions',
        payload: {
          message: renderedText || ' ',
          ...(campaign.media_url ? { headerImageUrl: campaign.media_url } : {}),
          buttonActions: renderedButtons.map((b) =>
            /^https?:\/\//i.test(b.value)
              ? { type: 'URL', label: b.label, url: b.value }
              : { type: 'REPLY', label: b.label, id: b.value }
          ),
          fallback: 'auto',
        },
      };
    }

    if (campaign.message_type === 'text') {
      return { type: 'text', payload: { message: renderedText } };
    }
    if (campaign.message_type === 'image') {
      return { type: 'image', payload: { image: campaign.media_url, caption: renderedText || undefined } };
    }
    if (campaign.message_type === 'video') {
      return { type: 'video', payload: { video: campaign.media_url, caption: renderedText || undefined } };
    }
    if (campaign.message_type === 'audio') {
      return { type: 'audio', payload: { audio: campaign.media_url, ptt: true } };
    }
    return {
      type: 'document',
      payload: {
        document: campaign.media_url,
        fileName: campaign.media_filename ?? 'arquivo.pdf',
        caption: renderedText || undefined,
      },
    };
  }

  private async processCampaign(campaign: CampaignRecord): Promise<void> {
    if (!isWithinSendingWindow(campaign.window_start, campaign.window_end, campaign.timezone)) {
      await this.repo.setCampaignNextDispatch(
        campaign.id,
        new Date(Date.now() + 60_000),
        `Aguardando janela de horário (${campaign.window_start} - ${campaign.window_end})`
      );
      return;
    }

    const instance = await this.repo.getInstanceById(campaign.instance_id);
    if (!instance || instance.status !== 'CONNECTED') {
      await this.repo.setCampaignNextDispatch(
        campaign.id,
        new Date(Date.now() + 15_000),
        `Instância indisponível (${instance?.status ?? 'REMOVIDA'})`
      );
      return;
    }

    const recipient = await this.repo.popNextPendingCampaignRecipient(campaign.id);
    if (!recipient) {
      await this.repo.syncCampaignRecipientsFromQueue();
      return;
    }

    if (campaign.respect_opt_out) {
      const optedOut = await this.repo.isOptedOut(campaign.instance_id, recipient.phone);
      if (optedOut) {
        await this.repo.markCampaignRecipientSkippedOptOut(recipient.id);
        await this.repo.setCampaignNextDispatch(campaign.id, new Date());
        return;
      }
    }

    const renderedText = renderCampaignTemplate(campaign.template_text, {
      phone: recipient.phone,
      name: recipient.name,
      variables: recipient.variables,
    });

    if (campaign.message_type === 'text' && !renderedText) {
      await this.repo.setCampaignNextDispatch(
        campaign.id,
        new Date(),
        'Mensagem vazia após renderização de template'
      );
      await this.repo.markCampaignRecipientSkippedOptOut(recipient.id);
      return;
    }

    const queueId = crypto.randomUUID();
    const spec = this.buildQueueJobSpec(campaign, recipient, renderedText);

    await this.repo.enqueueMessage({
      id: queueId,
      instanceId: campaign.instance_id,
      phone: recipient.phone,
      type: spec.type,
      payload: spec.payload,
      clientRef: `campaign:${campaign.id}`,
    });

    await this.repo.markCampaignRecipientQueued(recipient.id, queueId, renderedText);
    this.queueCoordinator.ensureWorker(campaign.instance_id);

    const minSec = Math.max(1, campaign.min_delay_sec);
    const maxSec = Math.max(minSec, campaign.max_delay_sec);
    const delayMs = randomInt(minSec * 1000, maxSec * 1000);
    await this.repo.setCampaignNextDispatch(campaign.id, new Date(Date.now() + delayMs), null);
  }
}
