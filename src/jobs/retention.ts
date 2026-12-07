import { getEnv } from '../config/env.js';
import { GatewayRepository } from '../db/repositories.js';
import { logger } from '../utils/logger.js';
import { deleteStoredMediaFiles } from '../wa/media.js';

export class RetentionJob {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly repo: GatewayRepository) {}

  start(intervalMs = 3_600_000): void {
    if (this.timer) return;
    setTimeout(() => {
      void this.runOnce();
    }, 60_000).unref();

    this.timer = setInterval(() => {
      void this.runOnce();
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(): Promise<void> {
    try {
      const { RETENTION_DAYS } = getEnv();
      const { deletedMessages, mediaItems } = await this.repo.cleanupExpiredData(RETENTION_DAYS);
      await deleteStoredMediaFiles(mediaItems);
      if (deletedMessages > 0 || mediaItems.length > 0) {
        logger.info({ deletedMessages, deletedMedia: mediaItems.length }, 'Limpeza periódica LGPD concluída');
      }
    } catch (err) {
      logger.error({ err }, 'Falha ao executar limpeza periódica LGPD');
    }
  }
}
