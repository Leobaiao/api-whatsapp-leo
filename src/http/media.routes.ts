import fs from 'node:fs/promises';
import { Router } from 'express';
import { GatewayRepository } from '../db/repositories.js';
import { getSignedS3DownloadUrl, verifyMediaSignature } from '../wa/media.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createMediaRouter(repo: GatewayRepository): Router {
  const router = Router();

  router.get('/:fileId', async (req, res, next) => {
    try {
      const { fileId } = req.params;
      const exp = typeof req.query.exp === 'string' ? req.query.exp : '';
      const sig = typeof req.query.sig === 'string' ? req.query.sig : '';

      if (!UUID_REGEX.test(fileId) || !exp || !sig || !verifyMediaSignature(fileId, exp, sig)) {
        res.status(403).json({ error: 'INVALID_OR_EXPIRED_MEDIA_SIGNATURE' });
        return;
      }

      const media = await repo.getMediaPathById(fileId);
      if (!media) {
        res.status(404).json({ error: 'MEDIA_NOT_FOUND' });
        return;
      }

      if (media.media_storage === 's3') {
        const s3Url = await getSignedS3DownloadUrl(media.media_path, 300);
        res.redirect(302, s3Url);
        return;
      }

      const content = await fs.readFile(media.media_path).catch(() => null);
      if (!content) {
        res.status(404).json({ error: 'MEDIA_FILE_MISSING' });
        return;
      }

      if (media.media_mime) {
        res.setHeader('Content-Type', media.media_mime);
      }
      if (media.media_filename) {
        res.setHeader('Content-Disposition', `inline; filename="${media.media_filename.replace(/"/g, '')}"`);
      }
      res.send(content);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
