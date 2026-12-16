import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getEnv } from '../config/env.js';
import { constantTimeEqual, hashToken } from '../db/crypto.js';
import { GatewayRepository } from '../db/repositories.js';
import type { InstanceRecord } from '../types/domain.js';
import { logger, redactTokenInPath } from '../utils/logger.js';

declare global {
  namespace Express {
    interface Request {
      instance?: InstanceRecord;
      isBearerAuth?: boolean;
    }
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();
  res.on('finish', () => {
    logger.info(
      {
        method: req.method,
        path: redactTokenInPath(req.originalUrl),
        status: res.statusCode,
        durationMs: Date.now() - start,
      },
      'HTTP request'
    );
  });
  next();
}

export function createIpRateLimiter() {
  return rateLimit({
    windowMs: 1000,
    limit: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'RATE_LIMIT_IP_EXCEEDED' },
  });
}

export function createInstanceRateLimiter() {
  return rateLimit({
    windowMs: 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.params.id || req.ip || 'unknown',
    message: { error: 'RATE_LIMIT_INSTANCE_EXCEEDED' },
  });
}

export function requireAdminToken(req: Request, res: Response, next: NextFunction): void {
  const env = getEnv();
  const adminHeader = req.header('Admin-Token');
  const authHeader = req.header('Authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;

  if (bearerToken) {
    if (!constantTimeEqual(bearerToken, env.ADMIN_TOKEN)) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Token administrativo inválido ou ausente.' },
      });
      return;
    }
    req.isBearerAuth = true;
    next();
    return;
  }

  if (!adminHeader || !constantTimeEqual(adminHeader, env.ADMIN_TOKEN)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  next();
}

export function createRequireInstanceBearerAuth(repo: GatewayRepository) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const authHeader = req.header('Authorization');
      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

      if (!token) {
        res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Token da instância inválido ou ausente.' },
        });
        return;
      }

      const tokenHash = hashToken(token);
      const instance = await repo.getInstanceByTokenHash(tokenHash);
      const dummyHash = '0'.repeat(64);
      const matches = constantTimeEqual(tokenHash, instance?.token_hash ?? dummyHash);

      if (!instance || !matches) {
        res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Token da instância inválido ou ausente.' },
        });
        return;
      }

      req.instance = instance;
      req.isBearerAuth = true;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function createRequireInstanceAuth(repo: GatewayRepository) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const env = getEnv();
      const clientToken = req.header('Client-Token');
      const instanceId = req.params.id;
      const urlToken = req.params.token;

      if (!clientToken || !urlToken || !instanceId || !UUID_REGEX.test(instanceId)) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }

      if (!constantTimeEqual(clientToken, env.CLIENT_TOKEN)) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }

      const instance = await repo.getInstanceById(instanceId);
      const tokenHash = hashToken(urlToken);

      // Sempre executa comparação em tempo constante mesmo se a instância não existir
      const dummyHash = '0'.repeat(64);
      const matches = constantTimeEqual(tokenHash, instance?.token_hash ?? dummyHash);

      if (!instance || !matches) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }

      req.instance = instance;
      next();
    } catch (err) {
      next(err);
    }
  };
}
