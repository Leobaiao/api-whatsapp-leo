import { describe, expect, it } from 'vitest';
import {
  applyWarmupCap,
  evaluateThrottle,
  getWarmupFactor,
  isRestrictionError,
  sanitizeLimits,
  shouldTriggerSafetyPause,
} from '../src/queue/limits.js';
import { buildFallbackNumberedText } from '../src/wa/interactive.js';

describe('limites anti-banimento (D5 / §8)', () => {
  it('restringe limites configurados aos tetos máximos permitidos', () => {
    const limits = sanitizeLimits({
      minDelay: 0,
      maxDelay: 99,
      perMinute: 100,
      perHour: 999,
      perDay: 5000,
      newChatsPerDay: 500,
    });
    expect(limits.minDelay).toBe(1);
    expect(limits.maxDelay).toBe(30);
    expect(limits.perMinute).toBe(30);
    expect(limits.perHour).toBe(400);
    expect(limits.perDay).toBe(2000);
    expect(limits.newChatsPerDay).toBe(150);
  });

  it('aplica aquecimento de 20% ao dia do 1º ao 5º dia', () => {
    const firstConn = new Date('2026-12-01T00:00:00Z');
    expect(getWarmupFactor(firstConn, new Date('2026-12-01T12:00:00Z'))).toBeCloseTo(0.2);
    expect(getWarmupFactor(firstConn, new Date('2026-12-02T12:00:00Z'))).toBeCloseTo(0.4);
    expect(getWarmupFactor(firstConn, new Date('2026-12-03T12:00:00Z'))).toBeCloseTo(0.6);
    expect(getWarmupFactor(firstConn, new Date('2026-12-04T12:00:00Z'))).toBeCloseTo(0.8);
    expect(getWarmupFactor(firstConn, new Date('2026-12-05T12:00:00Z'))).toBeCloseTo(1.0);
    expect(applyWarmupCap(1000, 0.2)).toBe(200);
  });

  it('respeita teto por minuto (UC-07) e novas conversas no aquecimento', () => {
    const limits = sanitizeLimits({ perMinute: 5, perDay: 1000, newChatsPerDay: 50 });
    const firstConn = new Date('2026-12-01T00:00:00Z');
    const now = new Date('2026-12-01T10:00:00Z');

    // 4 enviadas no minuto -> liberado
    expect(
      evaluateThrottle({
        limits,
        firstConnectedAt: firstConn,
        sentLastMinute: 4,
        sentLastHour: 4,
        sentToday: 4,
        newChatsToday: 4,
        isNewChat: true,
        now,
      }).blocked
    ).toBe(false);

    // 5 enviadas no minuto -> bloqueado por perMinute
    const minBlock = evaluateThrottle({
      limits,
      firstConnectedAt: firstConn,
      sentLastMinute: 5,
      sentLastHour: 5,
      sentToday: 5,
      newChatsToday: 5,
      isNewChat: true,
      now,
    });
    expect(minBlock.blocked).toBe(true);
    expect(minBlock.limitName).toBe('perMinute');
    expect(minBlock.resumeAt).toBeInstanceOf(Date);
    expect(minBlock.cap).toBe(5);
    expect(minBlock.current).toBe(5);
    expect(minBlock.warmupFactor).toBeCloseTo(0.2);

    // No 1º dia (20% de 50 = 10 novas conversas), 10ª conversa nova bloqueia apenas se isNewChat=true
    const newChatBlocked = evaluateThrottle({
      limits,
      firstConnectedAt: firstConn,
      sentLastMinute: 0,
      sentLastHour: 10,
      sentToday: 10,
      newChatsToday: 10,
      isNewChat: true,
      now,
    });
    expect(newChatBlocked.blocked).toBe(true);
    expect(newChatBlocked.limitName).toBe('newChatsPerDay');
    expect(newChatBlocked.cap).toBe(10);
    expect(newChatBlocked.current).toBe(10);
    expect(newChatBlocked.warmupFactor).toBeCloseTo(0.2);

    const existingChatAllowed = evaluateThrottle({
      limits,
      firstConnectedAt: firstConn,
      sentLastMinute: 0,
      sentLastHour: 10,
      sentToday: 10,
      newChatsToday: 10,
      isNewChat: false,
      now,
    });
    expect(existingChatAllowed.blocked).toBe(false);
  });

  it('aciona parada de segurança (>10% erro / UC-21) sem falsos positivos na 1ª mensagem', () => {
    expect(shouldTriggerSafetyPause({ total: 1, failed: 1 })).toBe(false);
    expect(shouldTriggerSafetyPause({ total: 10, failed: 1 })).toBe(false);
    expect(shouldTriggerSafetyPause({ total: 10, failed: 2 })).toBe(true);
    expect(shouldTriggerSafetyPause({ total: 50, failed: 5 })).toBe(false);
    expect(shouldTriggerSafetyPause({ total: 50, failed: 6 })).toBe(true);
    expect(isRestrictionError('429 rate-overlimit')).toBe(true);
    expect(isRestrictionError('NUMBER_NOT_ON_WHATSAPP')).toBe(false);
  });

  it('monta texto numerado do Plano B (preparo D4)', () => {
    const built = buildFallbackNumberedText('Ficou tudo certo?', [
      { id: 'sim', label: 'Sim, resolvido' },
      { id: 'nao', label: 'Não, reabrir' },
    ]);
    expect(built.text).toContain('1 - Sim, resolvido');
    expect(built.text).toContain('2 - Não, reabrir');
    expect(built.optionsMap['2'].id).toBe('nao');
  });
});
