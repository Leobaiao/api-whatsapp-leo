import { describe, expect, it, vi } from 'vitest';
import type { GatewayRepository } from '../src/db/repositories.js';
import { convertToOggOpus } from '../src/wa/audio.js';
import {
  buildActionFallbackText,
  buildOptionListFallbackText,
  extractNativeButtonReply,
  isOptOutKeyword,
  matchFallbackReply,
  sendInteractiveWithFallback,
  type InteractiveRelaySocket,
} from '../src/wa/interactive.js';
import fs from 'node:fs/promises';

describe('botões, Plano B, extração nativa, áudio e descadastro (Fase 2)', () => {
  it('formata Plano B para botões de ação (UC-14) e lista de opções (UC-15)', () => {
    const actionText = buildActionFallbackText('Seu boleto está pronto.', [
      { type: 'URL', label: 'Abrir boleto', url: 'https://altdesk.com.br' },
      { type: 'COPY', label: 'Copiar código', code: '34191.79001' },
      { type: 'CALL', label: 'Falar conosco', phone: '5511973798041' },
    ]);
    expect(actionText).toContain('Abrir boleto: https://altdesk.com.br');
    expect(actionText).toContain('Copiar código: 34191.79001');
    expect(actionText).toContain('Falar conosco: (11) 97379-8041');

    const listBuilt = buildOptionListFallbackText('Escolha o assunto:', {
      title: 'Assuntos',
      sections: [
        {
          title: 'Suporte',
          rows: [
            { id: 'impressora', title: 'Impressora', description: 'Não imprime' },
            { id: 'rede', title: 'Internet / rede' },
          ],
        },
      ],
    });
    expect(listBuilt.text).toContain('1 - Impressora (Não imprime)');
    expect(listBuilt.text).toContain('2 - Internet / rede');
    expect(listBuilt.optionsMap['1']).toEqual({ id: 'impressora', label: 'Impressora' });
  });

  it('reconhece respostas do Plano B ("2", "1 -", "um", texto exato) (UC-12)', () => {
    const map = {
      '1': { id: 'sim', label: 'Sim, resolvido' },
      '2': { id: 'nao', label: 'Não, reabrir' },
    };
    expect(matchFallbackReply('2', map)).toEqual({ buttonId: 'nao', label: 'Não, reabrir' });
    expect(matchFallbackReply('1 -', map)).toEqual({ buttonId: 'sim', label: 'Sim, resolvido' });
    expect(matchFallbackReply('um', map)).toEqual({ buttonId: 'sim', label: 'Sim, resolvido' });
    expect(matchFallbackReply('Sim, resolvido', map)).toEqual({
      buttonId: 'sim',
      label: 'Sim, resolvido',
    });
    expect(matchFallbackReply('não entendi', map)).toBeNull();
  });

  it('extrai clique nativo de buttonsResponseMessage, listResponseMessage e interactiveResponseMessage', () => {
    expect(
      extractNativeButtonReply({
        buttonsResponseMessage: { selectedButtonId: 'nao', selectedDisplayText: 'Não, reabrir' },
      } as never)
    ).toEqual({ type: 'button_reply', buttonId: 'nao', label: 'Não, reabrir' });

    expect(
      extractNativeButtonReply({
        listResponseMessage: {
          title: 'Impressora',
          singleSelectReply: { selectedRowId: 'impressora' },
        },
      } as never)
    ).toEqual({ type: 'list_reply', buttonId: 'impressora', label: 'Impressora' });

    expect(
      extractNativeButtonReply({
        ephemeralMessage: {
          message: {
            interactiveResponseMessage: {
              nativeFlowResponseMessage: {
                paramsJson: JSON.stringify({ id: 'sim', display_text: 'Sim, resolvido' }),
              },
            },
          },
        },
      } as never)
    ).toEqual({ type: 'button_reply', buttonId: 'sim', label: 'Sim, resolvido' });
  });

  it('detecta palavras-chave de descadastro SAIR / PARAR / STOP (UC-16)', () => {
    expect(isOptOutKeyword('SAIR')).toBe(true);
    expect(isOptOutKeyword('  parar ')).toBe(true);
    expect(isOptOutKeyword('Stop')).toBe(true);
    expect(isOptOutKeyword('quero sair depois')).toBe(false);
  });

  it('aplica Plano B quando fallback=always, buttonsEnabled=false ou falha nativa (UC-12, UC-13)', async () => {
    const saveFallbackMenu = vi.fn(async () => undefined);
    const repo = { saveFallbackMenu } as unknown as GatewayRepository;

    const sendMessage = vi.fn(async () => ({ key: { id: 'wa-fallback-1' } }));
    const relayFail = vi.fn(async () => {
      throw new Error('WhatsApp rejeitou interactive');
    });

    const sock: InteractiveRelaySocket = {
      user: { id: '5511999990000@s.whatsapp.net' },
      sendMessage: sendMessage as never,
      relayMessage: relayFail,
    };

    const payload = {
      message: 'Ficou tudo certo?',
      buttonList: {
        buttons: [
          { id: 'sim', label: 'Sim' },
          { id: 'nao', label: 'Não' },
        ],
      },
      fallback: 'auto',
    };

    // 1. buttonsEnabled=false com fallback=auto -> Plano B direto sem chamar relayMessage
    const disabledRes = await sendInteractiveWithFallback({
      instanceId: 'inst-1',
      phone: '5511988887777',
      jid: '5511988887777@s.whatsapp.net',
      kind: 'button_list',
      payload,
      buttonsEnabled: false,
      sock,
      repo,
    });
    expect(disabledRes.viaFallback).toBe(true);
    expect(relayFail).not.toHaveBeenCalled();
    expect(saveFallbackMenu).toHaveBeenCalledTimes(1);

    // 2. buttonsEnabled=true, relay falha, fallback=auto -> Plano B
    const autoFallbackRes = await sendInteractiveWithFallback({
      instanceId: 'inst-1',
      phone: '5511988887777',
      jid: '5511988887777@s.whatsapp.net',
      kind: 'button_list',
      payload,
      buttonsEnabled: true,
      sock,
      repo,
    });
    expect(autoFallbackRes.viaFallback).toBe(true);
    expect(relayFail).toHaveBeenCalledTimes(1);

    // 3. fallback=never -> propaga erro se falhar
    await expect(
      sendInteractiveWithFallback({
        instanceId: 'inst-1',
        phone: '5511988887777',
        jid: '5511988887777@s.whatsapp.net',
        kind: 'button_list',
        payload: { ...payload, fallback: 'never' },
        buttonsEnabled: true,
        sock,
        repo,
      })
    ).rejects.toThrow();

    // 4. button_actions com COPY em fallback=auto -> vai ao Plano B sem chamar relayMessage
    relayFail.mockClear();
    const copyRes = await sendInteractiveWithFallback({
      instanceId: 'inst-1',
      phone: '5511988887777',
      jid: '5511988887777@s.whatsapp.net',
      kind: 'button_actions',
      payload: {
        message: 'Boleto pronto.',
        buttonActions: [
          { type: 'URL', label: 'Abrir', url: 'https://altdesk.com.br' },
          { type: 'COPY', label: 'Copiar', code: '34191.79001' },
        ],
        fallback: 'auto',
      },
      buttonsEnabled: true,
      sock,
      repo,
    });
    expect(copyRes.viaFallback).toBe(true);
    expect(relayFail).not.toHaveBeenCalled();

    // 5. button_actions apenas com URL em fallback=auto -> tenta envio nativo (relayMessage)
    const relayOk = vi.fn(async () => 'wa-url-ok');
    const okSock: InteractiveRelaySocket = {
      user: { id: '5511999990000@s.whatsapp.net' },
      sendMessage: sendMessage as never,
      relayMessage: relayOk,
    };
    const urlRes = await sendInteractiveWithFallback({
      instanceId: 'inst-1',
      phone: '5511988887777',
      jid: '5511988887777@s.whatsapp.net',
      kind: 'button_actions',
      payload: {
        message: 'Portal disponível.',
        buttonActions: [{ type: 'URL', label: 'Abrir portal', url: 'https://altdesk.com.br' }],
        fallback: 'auto',
      },
      buttonsEnabled: true,
      sock: okSock,
      repo,
    });
    expect(urlRes.viaFallback).toBe(false);
    expect(relayOk).toHaveBeenCalledTimes(1);
  });

  it('converte áudio via ffmpeg runner limpando arquivos temporários (UC-17)', async () => {
    const out = await convertToOggOpus(Buffer.from('fake-mp3'), async (_inPath, outPath) => {
      await fs.writeFile(outPath, Buffer.from('fake-ogg-opus'));
    });
    expect(out.toString()).toBe('fake-ogg-opus');
  });
});
