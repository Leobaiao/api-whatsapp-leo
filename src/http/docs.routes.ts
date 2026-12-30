import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { getEnv } from '../config/env.js';
import { buildOpenApiSpec } from '../docs/openapi.js';

export function createDocsRouter(): Router {
  const router = Router();
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const docsHtmlPath = [
    path.join(__dirname, '..', 'docs', 'public', 'index.html'),
    path.join(process.cwd(), 'src', 'docs', 'public', 'index.html'),
    path.join(process.cwd(), 'dist', 'docs', 'public', 'index.html'),
  ].find((p) => fs.existsSync(p));

  router.get('/openapi.json', (_req, res) => {
    const env = getEnv();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json(buildOpenApiSpec(env.PUBLIC_BASE_URL));
  });

  router.get('/docs', (_req, res) => {
    if (!docsHtmlPath) {
      res.status(500).send('Documentação HTML não encontrada');
      return;
    }
    res.sendFile(docsHtmlPath);
  });

  return router;
}
