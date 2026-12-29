import {
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  proto,
  type WAMessage,
} from '@whiskeysockets/baileys';
import { GatewayRepository } from '../db/repositories.js';
import { logger } from '../utils/logger.js';
import { resolveOutboundMedia } from './media.js';

export type FallbackMode = 'auto' | 'always' | 'never';

/**
 * Mapa centralizado (§4 / D4) indicando quais tipos interativos nativos entregam
 * de forma confiável no WhatsApp não oficial. Tipos marcados como `false` usam
 * automaticamente o Plano B quando `fallback === 'auto'`, evitando descarte
 * silencioso pelo servidor do WhatsApp (1 tico sem DELIVERED).
 */
export const NATIVE_SUPPORTED_KINDS: Record<
  'button_list' | 'button_actions' | 'option_list',
  boolean
> = {
  button_list: true,
  button_actions: true,
  option_list: true,
};

/**
 * Tipos de botão de ação que o WhatsApp entrega nativamente em contas comuns.
 * `URL` (cta_url) validado com entrega nativa; `COPY` e `CALL` sofrem descarte
 * silencioso (1 tico sem DELIVERED) e usam Plano B automático quando fallback='auto'.
 */
export const NATIVE_SUPPORTED_ACTION_TYPES: Record<ButtonAction['type'], boolean> = {
  URL: true,
  REPLY: true,
  COPY: false,
  CALL: false,
};

export interface ButtonOption {
  id: string;
  label: string;
}

export interface ButtonAction {
  type: 'URL' | 'CALL' | 'COPY' | 'REPLY';
  label: string;
  id?: string;
  url?: string;
  phone?: string;
  code?: string;
}

export interface OptionList {
  title: string;
  buttonLabel?: string;
  sections: Array<{
    title: string;
    rows: Array<{ id: string; title: string; description?: string }>;
  }>;
}

export interface InteractiveRelaySocket {
  user?: { id?: string };
  waUploadToServer?: (
    filePath: string | Buffer | NodeJS.ReadableStream,
    opts: { mediaType: string; fileEncSha256B64: string; timeoutMs?: number }
  ) => Promise<{ mediaUrl: string; directPath: string; meta_hmac?: string; ts?: number }>;
  sendMessage(
    jid: string,
    content: Record<string, unknown>,
    options?: Record<string, unknown>
  ): Promise<WAMessage | undefined>;
  relayMessage?: (
    jid: string,
    message: proto.IMessage,
    options: { messageId?: string; additionalNodes?: Array<Record<string, unknown>> }
  ) => Promise<string>;
}

const PORTUGUESE_NUMBER_WORDS: Record<string, string> = {
  um: '1',
  uma: '1',
  dois: '2',
  duas: '2',
  tres: '3',
  quatro: '4',
  cinco: '5',
  seis: '6',
  sete: '7',
  oito: '8',
  nove: '9',
  dez: '10',
};

function normalizeText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function formatBrazilianPhoneDisplay(rawPhone: string): string {
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    const ddd = digits.slice(2, 4);
    const local = digits.slice(4);
    if (local.length === 9) {
      return `(${ddd}) ${local.slice(0, 5)}-${local.slice(5)}`;
    }
    if (local.length === 8) {
      return `(${ddd}) ${local.slice(0, 4)}-${local.slice(4)}`;
    }
  }
  return rawPhone;
}

export function buildFallbackNumberedText(
  message: string,
  options: ButtonOption[]
): { text: string; optionsMap: Record<string, ButtonOption> } {
  const optionsMap: Record<string, ButtonOption> = {};
  const lines = options.map((opt, idx) => {
    const num = String(idx + 1);
    optionsMap[num] = opt;
    return `${num} - ${opt.label}`;
  });
  const text = `${message}\n\n${lines.join('\n')}\n\nResponda com o número.`;
  return { text, optionsMap };
}

export function buildActionFallbackText(message: string, actions: ButtonAction[]): string {
  const parts = actions.map((action) => {
    if (action.type === 'URL') {
      return `${action.label}: ${action.url ?? ''}`.trim();
    }
    if (action.type === 'COPY') {
      return `${action.label}: ${action.code ?? ''}`.trim();
    }
    if (action.type === 'REPLY') {
      return `${action.label}${action.id && action.id !== action.label ? ` (${action.id})` : ''}`.trim();
    }
    return `${action.label}: ${formatBrazilianPhoneDisplay(action.phone ?? '')}`.trim();
  });
  return `${message}\n\n${parts.join(' · ')}`;
}

export function buildOptionListFallbackText(
  message: string,
  optionList: OptionList
): { text: string; optionsMap: Record<string, ButtonOption> } {
  const flatOptions: ButtonOption[] = [];
  for (const section of optionList.sections) {
    for (const row of section.rows) {
      flatOptions.push({
        id: row.id,
        label: row.description ? `${row.title} (${row.description})` : row.title,
      });
    }
  }
  const built = buildFallbackNumberedText(message, flatOptions);
  // Preserva também o título puro no optionsMap para match por texto exato
  for (const section of optionList.sections) {
    for (const row of section.rows) {
      const entry = Object.values(built.optionsMap).find((o) => o.id === row.id);
      if (entry) {
        entry.label = row.title;
      }
    }
  }
  return built;
}

export function matchFallbackReply(
  incomingText: string,
  optionsMap: Record<string, ButtonOption>
): { buttonId: string; label: string } | null {
  const normalized = normalizeText(incomingText);
  if (!normalized) return null;

  // 1. Número direto: "1", "1 -", "1.", "1)", "opcao 1"
  const numMatch = /^(?:opcao\s+)?(\d{1,2})(?:\s*[-.):].*)?$/.exec(normalized);
  if (numMatch) {
    const opt = optionsMap[numMatch[1]];
    if (opt) return { buttonId: opt.id, label: opt.label };
  }

  // 2. Número por extenso: "um", "dois", "três", etc.
  const wordNum = PORTUGUESE_NUMBER_WORDS[normalized];
  if (wordNum && optionsMap[wordNum]) {
    const opt = optionsMap[wordNum];
    return { buttonId: opt.id, label: opt.label };
  }

  // 3. Texto exato da opção ou ID (UC-12: "Sim, resolvido")
  for (const opt of Object.values(optionsMap)) {
    if (normalizeText(opt.label) === normalized || normalizeText(opt.id) === normalized) {
      return { buttonId: opt.id, label: opt.label };
    }
  }

  return null;
}

export function extractNativeButtonReply(
  rawMessage: proto.IMessage | null | undefined
): { type: 'button_reply' | 'list_reply'; buttonId: string; label: string } | null {
  if (!rawMessage) return null;

  const unwrapped =
    rawMessage.viewOnceMessage?.message ??
    rawMessage.viewOnceMessageV2?.message ??
    rawMessage.ephemeralMessage?.message ??
    rawMessage;

  if (unwrapped.buttonsResponseMessage) {
    const id = unwrapped.buttonsResponseMessage.selectedButtonId ?? '';
    const label = unwrapped.buttonsResponseMessage.selectedDisplayText ?? id;
    if (id) return { type: 'button_reply', buttonId: id, label };
  }

  if (unwrapped.templateButtonReplyMessage) {
    const id = unwrapped.templateButtonReplyMessage.selectedId ?? '';
    const label = unwrapped.templateButtonReplyMessage.selectedDisplayText ?? id;
    if (id) return { type: 'button_reply', buttonId: id, label };
  }

  if (unwrapped.listResponseMessage) {
    const id = unwrapped.listResponseMessage.singleSelectReply?.selectedRowId ?? '';
    const label = unwrapped.listResponseMessage.title ?? id;
    if (id) return { type: 'list_reply', buttonId: id, label };
  }

  if (unwrapped.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const params = JSON.parse(
        unwrapped.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson
      ) as { id?: string; display_text?: string; title?: string };
      if (params.id) {
        return {
          type: 'button_reply',
          buttonId: params.id,
          label: params.display_text ?? params.title ?? params.id,
        };
      }
    } catch {
      // ignora JSON inválido
    }
  }

  return null;
}

export function isOptOutKeyword(text: string): boolean {
  return /^(sair|parar|stop)$/i.test(text.trim());
}

async function sendNativeInteractive(
  sock: InteractiveRelaySocket,
  jid: string,
  params: {
    bodyText: string;
    footerText?: string;
    headerTitle?: string;
    headerImage?: { buffer: Buffer; mimeType?: string };
    buttons: Array<{ name: string; buttonParamsJson: string }>;
    flowName: string;
  },
  quotedOptions?: Record<string, unknown>
): Promise<string> {
  if (typeof sock.relayMessage !== 'function') {
    throw new Error('Socket não suporta relayMessage para mensagens interativas');
  }

  let header: proto.Message.InteractiveMessage.IHeader | undefined;
  if (params.headerImage && typeof sock.waUploadToServer === 'function') {
    const media = await prepareWAMessageMedia(
      {
        image: params.headerImage.buffer,
        ...(params.headerImage.mimeType ? { mimetype: params.headerImage.mimeType } : {}),
      },
      { upload: sock.waUploadToServer as never }
    );
    header = proto.Message.InteractiveMessage.Header.create({
      ...(params.headerTitle ? { title: params.headerTitle } : {}),
      hasMediaAttachment: true,
      imageMessage: media.imageMessage,
    });
  } else if (params.headerTitle) {
    header = proto.Message.InteractiveMessage.Header.create({
      title: params.headerTitle,
      hasMediaAttachment: false,
    });
  }

  const interactiveMessage = proto.Message.InteractiveMessage.create({
    body: proto.Message.InteractiveMessage.Body.create({ text: params.bodyText }),
    ...(params.footerText
      ? { footer: proto.Message.InteractiveMessage.Footer.create({ text: params.footerText }) }
      : {}),
    ...(header ? { header } : {}),
    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
      buttons: params.buttons,
      messageVersion: 1,
    }),
  });

  const waMessage = generateWAMessageFromContent(
    jid,
    {
      viewOnceMessage: {
        message: {
          messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
          },
          interactiveMessage,
        },
      },
    },
    {
      userJid: sock.user?.id ?? jid,
      ...(quotedOptions?.quoted ? { quoted: quotedOptions.quoted as WAMessage } : {}),
    }
  );

  if (!waMessage.message || !waMessage.key.id) {
    throw new Error('Falha ao montar mensagem interativa Baileys');
  }

  const nativeFlowAttrs =
    params.flowName === 'quick_reply'
      ? { name: 'quick_reply' }
      : { name: 'mixed', v: '9' };

  const additionalNodes: Array<Record<string, unknown>> = [
    {
      tag: 'biz',
      attrs: {},
      content: [
        {
          tag: 'interactive',
          attrs: { type: 'native_flow', v: '1' },
          content: [{ tag: 'native_flow', attrs: nativeFlowAttrs }],
        },
      ],
    },
  ];

  await sock.relayMessage(jid, waMessage.message, {
    messageId: waMessage.key.id,
    additionalNodes,
  });

  return waMessage.key.id;
}

export async function sendInteractiveWithFallback(params: {
  instanceId: string;
  phone: string;
  jid: string;
  kind: 'button_list' | 'button_actions' | 'option_list';
  payload: Record<string, unknown>;
  buttonsEnabled: boolean;
  sock: InteractiveRelaySocket;
  repo: GatewayRepository;
  quotedOptions?: Record<string, unknown>;
}): Promise<{ waMessageId: string; viaFallback: boolean }> {
  const fallbackMode = (params.payload.fallback as FallbackMode | undefined) ?? 'auto';
  const messageText = String(params.payload.message ?? '');
  const footerText = params.payload.footer ? String(params.payload.footer) : undefined;

  let fallbackText = messageText;
  let optionsMap: Record<string, ButtonOption> | null = null;
  let flowName = 'quick_reply';
  let headerTitle: string | undefined;
  let nativeButtons: Array<{ name: string; buttonParamsJson: string }> = [];

  if (params.kind === 'button_list') {
    const buttonList = params.payload.buttonList as { buttons: ButtonOption[] };
    const built = buildFallbackNumberedText(messageText, buttonList.buttons);
    fallbackText = built.text;
    optionsMap = built.optionsMap;
    flowName = 'quick_reply';
    nativeButtons = buttonList.buttons.map((b) => ({
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({ display_text: b.label, id: b.id }),
    }));
  } else if (params.kind === 'button_actions') {
    const actions = params.payload.buttonActions as ButtonAction[];
    fallbackText = buildActionFallbackText(messageText, actions);
    flowName = 'cta_url';
    nativeButtons = actions.map((a, idx) => {
      if (a.type === 'URL') {
        return {
          name: 'cta_url',
          buttonParamsJson: JSON.stringify({
            display_text: a.label,
            url: a.url ?? '',
            merchant_url: a.url ?? '',
          }),
        };
      }
      if (a.type === 'REPLY') {
        return {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: a.label,
            id: a.id ?? a.label,
          }),
        };
      }
      if (a.type === 'COPY') {
        return {
          name: 'cta_copy',
          buttonParamsJson: JSON.stringify({
            display_text: a.label,
            id: `copy_${idx + 1}`,
            copy_code: a.code ?? '',
          }),
        };
      }
      const callDigits = (a.phone ?? '').replace(/\D/g, '');
      return {
        name: 'cta_call',
        buttonParamsJson: JSON.stringify({
          display_text: a.label,
          id: `call_${idx + 1}`,
          phone_number: callDigits ? `+${callDigits}` : a.phone ?? '',
        }),
      };
    });
  } else {
    const optionList = params.payload.optionList as OptionList;
    const buttonLabel = String(params.payload.buttonLabel ?? optionList.buttonLabel ?? 'Ver opções');
    const built = buildOptionListFallbackText(messageText, optionList);
    fallbackText = built.text;
    optionsMap = built.optionsMap;
    flowName = 'single_select';
    headerTitle = optionList.title;
    nativeButtons = [
      {
        name: 'single_select',
        buttonParamsJson: JSON.stringify({
          title: buttonLabel,
          sections: optionList.sections.map((sec) => ({
            title: sec.title,
            rows: sec.rows.map((r) => ({
              id: r.id,
              title: r.title,
              ...(r.description ? { description: r.description } : {}),
            })),
          })),
        }),
      },
    ];
  }

  const headerImageUrl =
    typeof params.payload.headerImageUrl === 'string' && params.payload.headerImageUrl.trim()
      ? params.payload.headerImageUrl.trim()
      : null;
  const headerImage = headerImageUrl ? await resolveOutboundMedia(headerImageUrl) : undefined;

  const sendFallback = async (): Promise<{ waMessageId: string; viaFallback: boolean }> => {
    const sent = headerImage
      ? await params.sock.sendMessage(
          params.jid,
          {
            image: headerImage.buffer,
            caption: fallbackText,
            ...(headerImage.mimeType ? { mimetype: headerImage.mimeType } : {}),
          },
          params.quotedOptions
        )
      : await params.sock.sendMessage(params.jid, { text: fallbackText }, params.quotedOptions);
    const waMessageId = sent?.key?.id;
    if (!waMessageId) {
      throw new Error('WhatsApp não retornou messageId para o Plano B');
    }
    if (optionsMap) {
      await params.repo.saveFallbackMenu(params.instanceId, params.phone, optionsMap, 24);
    }
    return { waMessageId, viaFallback: true };
  };

  if (fallbackMode === 'always' || !params.buttonsEnabled) {
    if (fallbackMode === 'never') {
      throw new Error('Botões desabilitados na instância (buttonsEnabled=false) com fallback=never');
    }
    return sendFallback();
  }

  if (fallbackMode === 'auto' && !NATIVE_SUPPORTED_KINDS[params.kind]) {
    logger.info(
      { instanceId: params.instanceId, kind: params.kind },
      'Tipo interativo sem entrega nativa confiável; enviando via Plano B (D4)'
    );
    return sendFallback();
  }

  if (fallbackMode === 'auto' && params.kind === 'button_actions') {
    const actions = params.payload.buttonActions as ButtonAction[];
    const hasUnsupportedAction = actions.some((a) => !NATIVE_SUPPORTED_ACTION_TYPES[a.type]);
    if (hasUnsupportedAction) {
      logger.info(
        { instanceId: params.instanceId, actions: actions.map((a) => a.type) },
        'button_actions contém tipo bloqueado pelo WhatsApp (COPY/CALL); enviando via Plano B (D4)'
      );
      return sendFallback();
    }
  }

  try {
    const waMessageId = await sendNativeInteractive(
      params.sock,
      params.jid,
      {
        bodyText: messageText,
        footerText,
        headerTitle,
        headerImage,
        buttons: nativeButtons,
        flowName,
      },
      params.quotedOptions
    );
    return { waMessageId, viaFallback: false };
  } catch (err) {
    if (fallbackMode === 'never') {
      throw err;
    }
    logger.warn(
      { err, instanceId: params.instanceId, kind: params.kind },
      'Envio interativo nativo falhou; acionando Plano B (D4)'
    );
    return sendFallback();
  }
}
