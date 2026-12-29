import { DEFAULT_INSTANCE_LIMITS, type InstanceLimits } from '../types/domain.js';

export interface ThrottleResult {
  blocked: boolean;
  limitName?: 'perMinute' | 'perHour' | 'perDay' | 'newChatsPerDay';
  resumeAt?: Date;
  warmupFactor?: number;
  cap?: number;
  current?: number;
}

export function sanitizeLimits(input?: Partial<InstanceLimits>): InstanceLimits {
  const merged = { ...DEFAULT_INSTANCE_LIMITS, ...(input ?? {}) };
  const minDelay = clampInt(merged.minDelay, 1, 30, DEFAULT_INSTANCE_LIMITS.minDelay);
  const maxDelay = clampInt(merged.maxDelay, minDelay, 30, Math.max(minDelay, DEFAULT_INSTANCE_LIMITS.maxDelay));

  return {
    minDelay,
    maxDelay,
    perMinute: clampInt(merged.perMinute, 1, 30, DEFAULT_INSTANCE_LIMITS.perMinute),
    perHour: clampInt(merged.perHour, 1, 400, DEFAULT_INSTANCE_LIMITS.perHour),
    perDay: clampInt(merged.perDay, 1, 2000, DEFAULT_INSTANCE_LIMITS.perDay),
    newChatsPerDay: clampInt(merged.newChatsPerDay, 1, 150, DEFAULT_INSTANCE_LIMITS.newChatsPerDay),
    typingIndicator: typeof merged.typingIndicator === 'boolean' ? merged.typingIndicator : true,
  };
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Aquecimento de número novo (§8):
 * 1º dia = 20%, 2º dia = 40%, 3º dia = 60%, 4º dia = 80%, 5º dia+ = 100%.
 */
export function getWarmupFactor(firstConnectedAt: Date | null, now = new Date()): number {
  if (!firstConnectedAt) return 0.2;
  const elapsedMs = Math.max(0, now.getTime() - firstConnectedAt.getTime());
  const dayIndex = Math.floor(elapsedMs / 86_400_000); // 0 = 1º dia
  return Math.min(1, 0.2 * (dayIndex + 1));
}

export function applyWarmupCap(baseCap: number, factor: number): number {
  return Math.max(1, Math.floor(baseCap * factor));
}

export function startOfUtcDay(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
}

export function nextUtcDayStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
}

export function evaluateThrottle(params: {
  limits: InstanceLimits;
  firstConnectedAt: Date | null;
  sentLastMinute: number;
  sentLastHour: number;
  sentToday: number;
  newChatsToday: number;
  isNewChat: boolean;
  now?: Date;
}): ThrottleResult {
  const now = params.now ?? new Date();
  const factor = getWarmupFactor(params.firstConnectedAt, now);

  if (params.sentLastMinute >= params.limits.perMinute) {
    return {
      blocked: true,
      limitName: 'perMinute',
      resumeAt: new Date(now.getTime() + 60_000),
      warmupFactor: factor,
      cap: params.limits.perMinute,
      current: params.sentLastMinute,
    };
  }

  const effectivePerHour = applyWarmupCap(params.limits.perHour, factor);
  if (params.sentLastHour >= effectivePerHour) {
    return {
      blocked: true,
      limitName: 'perHour',
      resumeAt: new Date(now.getTime() + 15 * 60_000),
      warmupFactor: factor,
      cap: effectivePerHour,
      current: params.sentLastHour,
    };
  }

  const effectivePerDay = applyWarmupCap(params.limits.perDay, factor);
  if (params.sentToday >= effectivePerDay) {
    return {
      blocked: true,
      limitName: 'perDay',
      resumeAt: nextUtcDayStart(now),
      warmupFactor: factor,
      cap: effectivePerDay,
      current: params.sentToday,
    };
  }

  if (params.isNewChat) {
    const effectiveNewChats = applyWarmupCap(params.limits.newChatsPerDay, factor);
    if (params.newChatsToday >= effectiveNewChats) {
      return {
        blocked: true,
        limitName: 'newChatsPerDay',
        resumeAt: nextUtcDayStart(now),
        warmupFactor: factor,
        cap: effectiveNewChats,
        current: params.newChatsToday,
      };
    }
  }

  return { blocked: false };
}

/**
 * Parada de segurança (§8 e UC-21):
 * >10% de erro nos últimos 50 envios (com amostra mínima de 10) ou >= 6 falhas recentes.
 */
export function shouldTriggerSafetyPause(stats: { total: number; failed: number }): boolean {
  if (stats.failed >= 6) return true;
  if (stats.total >= 10 && stats.failed / stats.total > 0.1) return true;
  return false;
}

export function isRestrictionError(errorMessage: string): boolean {
  return /rate[-_ ]?overlimit|too many requests|429|403|restricted|spam|blocked/i.test(errorMessage);
}

export function computeTypingDelayMs(payload: Record<string, unknown>): number {
  const text = String(payload.message ?? payload.caption ?? '');
  const len = text.length;
  if (len <= 20) return 1000;
  if (len >= 120) return 3000;
  return Math.round(1000 + ((len - 20) / 100) * 2000);
}

export function randomInt(min: number, max: number): number {
  if (max <= min) return min;
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
