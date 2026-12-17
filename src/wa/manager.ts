import { EventEmitter } from 'node:events';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  type AuthenticationState,
  type BaileysEventEmitter,
  type ConnectionState,
  type proto,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { usePostgresAuthState } from './auth-postgres.js';
import { convertToOggOpus } from './audio.js';
import {
  extractNativeButtonReply,
  isOptOutKeyword,
  matchFallbackReply,
  sendInteractiveWithFallback,
} from './interactive.js';
import { resolveOutboundMedia, saveInboundMedia } from './media.js';
import { GatewayRepository } from '../db/repositories.js';
import { logger, maskPhone } from '../utils/logger.js';
import type { InstanceStatus, QueuedJobRecord, WebhookEventType } from '../types/domain.js';

export type WebhookEmitFn = (
  instanceId: string,
  event: WebhookEventType,
  conversationKey: string,
  payload: Record<string, unknown>
) => Promise<void>;

export interface SocketLike {
  ev: Pick<BaileysEventEmitter, 'on'>;
  user?: { id?: string; name?: string };
  signalRepository?: {
    lidMapping?: {
      getPNForLID?: (lid: string) => Promise<string | null> | string | null;
    };
  };
  requestPairingCode(phoneNumber: string): Promise<string>;
  sendPresenceUpdate(type: 'composing' | 'paused' | 'available', jid: string): Promise<void>;
  sendMessage(jid: string, content: Record<string, unknown>, options?: Record<string, unknown>): Promise<WAMessage | undefined>;
  relayMessage?: (
    jid: string,
    message: proto.IMessage,
    options: { messageId?: string; additionalNodes?: Array<Record<string, unknown>> }
  ) => Promise<string>;
  readMessages(keys: Array<{ remoteJid: string; id: string; participant?: string }>): Promise<void>;
  onWhatsApp(...jids: string[]): Promise<Array<{ exists: boolean; jid: string }> | undefined>;
  logout(): Promise<void>;
  end(error?: Error): void;
}

export type SocketFactory = (auth: AuthenticationState) => Promise<SocketLike>;
export type AuthStateFactory = (
  instanceId: string
) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;

interface ManagedSocketState {
  socket: SocketLike | null;
  qrText: string | null;
  qrImageBase64: string | null;
  qrExpiresAt: string | null;
  qrAttempts: number;
  qrExpiryTimer: NodeJS.Timeout | null;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  pendingSaveCreds: Promise<void>;
  mode: 'qr' | 'pairing' | 'session';
  stopping: boolean;
}

const RECONNECT_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000];
const MAX_QR_ATTEMPTS = 5;
const QR_TIMEOUT_MS = 20_000;

export function toWhatsAppJid(phoneOrGroup: string): string {
  if (phoneOrGroup.includes('@')) return phoneOrGroup;
  const digits = phoneOrGroup.replace(/\D/g, '');
  return `${digits}@s.whatsapp.net`;
}

export function extractDigitsFromJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  if (jid.endsWith('@g.us')) return jid;
  const normalized = jidNormalizedUser(jid);
  const digits = normalized.split('@')[0]?.replace(/\D/g, '') ?? '';
  return digits || null;
}

export function unwrapMessage(raw?: proto.IMessage | null): proto.IMessage | null {
  let current = raw ?? null;
  for (let i = 0; i < 6 && current; i++) {
    const next =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.viewOnceMessageV2Extension?.message ??
      current.documentWithCaptionMessage?.message ??
      current.editedMessage?.message ??
      null;
    if (!next) break;
    current = next;
  }
  return current;
}

export class InstanceManager extends EventEmitter {
  private readonly instances = new Map<string, ManagedSocketState>();
  private readonly baileysLogger = pino({ level: 'silent' });
  private readonly createSocket: SocketFactory;
  private readonly loadAuthState: AuthStateFactory;

  constructor(
    private readonly repo: GatewayRepository,
    private readonly emitWebhook: WebhookEmitFn,
    socketFactory?: SocketFactory,
    authStateFactory?: AuthStateFactory
  ) {
    super();
    this.createSocket = socketFactory ?? (async (auth) => this.defaultSocketFactory(auth));
    this.loadAuthState = authStateFactory ?? ((id) => usePostgresAuthState(id));
  }

  private async defaultSocketFactory(auth: AuthenticationState): Promise<SocketLike> {
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    const sock: WASocket = makeWASocket({
      auth,
      version,
      browser: Browsers.ubuntu('Chrome'),
      logger: this.baileysLogger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    return sock as unknown as SocketLike;
  }

  private getOrCreateState(instanceId: string): ManagedSocketState {
    let entry = this.instances.get(instanceId);
    if (!entry) {
      entry = {
        socket: null,
        qrText: null,
        qrImageBase64: null,
        qrExpiresAt: null,
        qrAttempts: 0,
        qrExpiryTimer: null,
        reconnectAttempt: 0,
        reconnectTimer: null,
        pendingSaveCreds: Promise.resolve(),
        mode: 'session',
        stopping: false,
      };
      this.instances.set(instanceId, entry);
    }
    return entry;
  }

  private clearTimers(entry: ManagedSocketState): void {
    if (entry.qrExpiryTimer) {
      clearTimeout(entry.qrExpiryTimer);
      entry.qrExpiryTimer = null;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  hasActiveSocket(instanceId: string): boolean {
    return Boolean(this.instances.get(instanceId)?.socket);
  }

  getProfileName(instanceId: string): string | null {
    return this.instances.get(instanceId)?.socket?.user?.name ?? null;
  }

  getCachedQrSnapshot(instanceId: string): { qrImageBase64: string | null; expiresAt: string | null } {
    const entry = this.instances.get(instanceId);
    return {
      qrImageBase64: entry?.qrImageBase64 ?? null,
      expiresAt: entry?.qrExpiresAt ?? null,
    };
  }

  async restoreConnectedInstances(): Promise<void> {
    const recoverable = await this.repo.listRecoverableInstances();
    logger.info({ count: recoverable.length }, 'Restaurando instâncias conectadas no boot');
    for (const inst of recoverable) {
      await this.connectInstance(inst.id, 'session').catch((err) => {
        logger.error({ err, instanceId: inst.id }, 'Erro ao restaurar instância no boot');
      });
    }
  }

  async connectInstance(instanceId: string, mode: 'qr' | 'pairing' | 'session'): Promise<void> {
    const instance = await this.repo.getInstanceById(instanceId);
    if (!instance) throw new Error('Instância não encontrada');

    const entry = this.getOrCreateState(instanceId);
    this.clearTimers(entry);
    entry.stopping = false;
    entry.mode = mode;

    if (entry.socket) {
      try {
        entry.socket.end();
      } catch {
        // Ignora erro ao encerrar socket anterior
      }
      entry.socket = null;
    }

    if (mode === 'qr' || mode === 'pairing') {
      entry.qrAttempts = 0;
      entry.qrText = null;
      entry.qrImageBase64 = null;
      await this.repo.clearInstanceSession(instanceId);
    }

    const { state, saveCreds } = await this.loadAuthState(instanceId);
    const sock = await this.createSocket(state);
    entry.socket = sock;

    sock.ev.on('creds.update', () => {
      entry.pendingSaveCreds = entry.pendingSaveCreds
        .then(() => saveCreds())
        .catch((err) => {
          logger.error({ err, instanceId }, 'Falha ao salvar credenciais no Postgres');
        });
    });

    sock.ev.on('connection.update', (update) => {
      void this.handleConnectionUpdate(instanceId, entry, sock, update);
    });

    sock.ev.on('messages.upsert', (event) => {
      void this.handleMessagesUpsert(instanceId, sock, event);
    });

    sock.ev.on('messages.update', (updates) => {
      void this.handleMessagesUpdate(instanceId, updates);
    });
  }

  private async transitionStatus(
    instanceId: string,
    status: InstanceStatus,
    options?: {
      phone?: string | null;
      lastError?: string | null;
      setConnectedNow?: boolean;
      clearConnectedSince?: boolean;
      reason?: string;
    }
  ): Promise<void> {
    const updated = await this.repo.updateInstanceStatus(instanceId, status, options);
    const phone = updated?.phone ?? options?.phone ?? null;
    this.emit('status', { instanceId, status, phone });

    if (updated?.api_mode === 'altapi') {
      const altStatus =
        status === 'CONNECTED'
          ? 'connected'
          : status === 'QR_PENDING'
            ? 'qr'
            : status === 'RECONNECTING'
              ? 'connecting'
              : 'disconnected';
      await this.emitWebhook(instanceId, 'instance.status', '_instance', {
        status: altStatus,
        phone,
        ...(options?.reason ? { reason: options.reason } : {}),
      });
      return;
    }

    await this.emitWebhook(instanceId, 'instance.status', '_instance', {
      status,
      phone,
      ...(options?.reason ? { reason: options.reason } : {}),
    });
  }

  private async handleConnectionUpdate(
    instanceId: string,
    entry: ManagedSocketState,
    sock: SocketLike,
    update: Partial<ConnectionState>
  ): Promise<void> {
    if (entry.socket !== sock) return;

    if (update.qr && entry.mode === 'qr') {
      entry.qrAttempts += 1;
      if (entry.qrAttempts > MAX_QR_ATTEMPTS) {
        await this.expireQrSession(instanceId, entry, sock);
        return;
      }

      entry.qrText = update.qr;
      entry.qrImageBase64 = await QRCode.toDataURL(update.qr);
      entry.qrExpiresAt = new Date(Date.now() + QR_TIMEOUT_MS).toISOString();
      await this.transitionStatus(instanceId, 'QR_PENDING', { clearConnectedSince: true });

      if (entry.qrExpiryTimer) clearTimeout(entry.qrExpiryTimer);
      entry.qrExpiryTimer = setTimeout(() => {
        if (entry.qrAttempts >= MAX_QR_ATTEMPTS) {
          void this.expireQrSession(instanceId, entry, sock);
        }
      }, QR_TIMEOUT_MS);
      entry.qrExpiryTimer.unref();
    }

    if (update.connection === 'open') {
      this.clearTimers(entry);
      entry.qrText = null;
      entry.qrImageBase64 = null;
      entry.qrExpiresAt = null;
      entry.qrAttempts = 0;
      entry.reconnectAttempt = 0;
      entry.mode = 'session';

      const phone = extractDigitsFromJid(sock.user?.id);
      await this.transitionStatus(instanceId, 'CONNECTED', {
        phone,
        lastError: null,
        setConnectedNow: true,
      });
      logger.info({ instanceId, phone: maskPhone(phone) }, 'Instância conectada ao WhatsApp');
      return;
    }

    if (update.connection === 'close') {
      if (entry.stopping) return;
      this.clearTimers(entry);
      entry.socket = null;

      const err = update.lastDisconnect?.error as { output?: { statusCode?: number }; message?: string } | undefined;
      const statusCode = err?.output?.statusCode;
      const errMsg = err?.message ?? (statusCode ? `Disconnect status ${statusCode}` : 'Conexão encerrada');

      if (statusCode === DisconnectReason.loggedOut) {
        await this.repo.clearInstanceSession(instanceId);
        await this.transitionStatus(instanceId, 'LOGGED_OUT', {
          lastError: 'Aparelho desconectado ou sessão invalidada',
          clearConnectedSince: true,
          reason: 'logged_out',
        });
        return;
      }

      if (statusCode === DisconnectReason.forbidden || statusCode === 403) {
        await this.transitionStatus(instanceId, 'BANNED', {
          lastError: errMsg,
          clearConnectedSince: true,
          reason: errMsg,
        });
        return;
      }

      // 515 (restartRequired) ocorre logo após ler o QR ou parear por código:
      // aguarda o flush de creds.update no Postgres e abre o novo socket autenticado imediatamente.
      if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
        logger.info({ instanceId }, 'Restart obrigatório (515) após pareamento; reconectando imediatamente');
        await entry.pendingSaveCreds;
        await this.connectInstance(instanceId, 'session').catch((restartErr) => {
          logger.error({ err: restartErr, instanceId }, 'Falha ao reconectar após 515 restartRequired');
        });
        return;
      }

      // Se estava aguardando QR e caiu sem conectar, não entra em loop infinito de reconexão
      if (entry.mode === 'qr' && entry.qrAttempts > 0) {
        await this.transitionStatus(instanceId, 'CREATED', {
          lastError: errMsg,
          clearConnectedSince: true,
          reason: 'qr_closed',
        });
        return;
      }

      await this.transitionStatus(instanceId, 'RECONNECTING', {
        lastError: errMsg,
        clearConnectedSince: true,
        reason: errMsg,
      });

      const delay = RECONNECT_BACKOFF_MS[Math.min(entry.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
      entry.reconnectAttempt += 1;
      entry.reconnectTimer = setTimeout(() => {
        void this.connectInstance(instanceId, 'session').catch((reconnectErr) => {
          logger.error({ err: reconnectErr, instanceId }, 'Falha ao tentar reconectar instância');
        });
      }, delay);
      entry.reconnectTimer.unref();
    }
  }

  private async expireQrSession(instanceId: string, entry: ManagedSocketState, sock: SocketLike): Promise<void> {
    this.clearTimers(entry);
    entry.stopping = true;
    entry.qrText = null;
    entry.qrImageBase64 = null;
    entry.qrExpiresAt = null;
    entry.socket = null;
    try {
      sock.end();
    } catch {
      // ignora
    }
    await this.transitionStatus(instanceId, 'CREATED', {
      lastError: 'QR code expirou após 5 tentativas',
      clearConnectedSince: true,
      reason: 'qr_expired',
    });
  }

  async getQrCode(instanceId: string): Promise<{ qr: string | null; image: string | null; status: InstanceStatus }> {
    const inst = await this.repo.getInstanceById(instanceId);
    if (!inst) throw new Error('Instância não encontrada');

    if (inst.status === 'CREATED' || inst.status === 'LOGGED_OUT') {
      await this.connectInstance(instanceId, 'qr');
      // Aguarda até 4s pela chegada do primeiro QR
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const current = this.instances.get(instanceId);
        if (current?.qrText) break;
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    const updated = await this.repo.getInstanceById(instanceId);
    const entry = this.instances.get(instanceId);
    return {
      qr: entry?.qrText ?? null,
      image: entry?.qrImageBase64 ?? null,
      status: updated?.status ?? inst.status,
    };
  }

  async getPairingCode(instanceId: string, phone: string): Promise<string> {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 10) {
      throw new Error('Telefone inválido para código de pareamento');
    }

    await this.transitionStatus(instanceId, 'QR_PENDING', { clearConnectedSince: true });
    await this.connectInstance(instanceId, 'pairing');

    const entry = this.instances.get(instanceId);
    if (!entry?.socket) throw new Error('Socket não inicializado');

    // Aguarda handshake inicial antes de solicitar o código de pareamento
    await new Promise((r) => setTimeout(r, 1500));
    const code = await entry.socket.requestPairingCode(digits);
    return code;
  }

  async restartInstance(instanceId: string): Promise<void> {
    const entry = this.getOrCreateState(instanceId);
    entry.stopping = true;
    this.clearTimers(entry);
    if (entry.socket) {
      try {
        entry.socket.end();
      } catch {
        // ignora
      }
      entry.socket = null;
    }
    await this.connectInstance(instanceId, 'session');
  }

  async disconnectInstance(instanceId: string): Promise<void> {
    const entry = this.getOrCreateState(instanceId);
    entry.stopping = true;
    this.clearTimers(entry);
    if (entry.socket) {
      try {
        await entry.socket.logout();
      } catch {
        try {
          entry.socket.end();
        } catch {
          // ignora
        }
      }
      entry.socket = null;
    }
    await this.repo.clearInstanceSession(instanceId);
    await this.transitionStatus(instanceId, 'LOGGED_OUT', {
      clearConnectedSince: true,
      reason: 'manual_disconnect',
    });
  }

  async pauseInstance(instanceId: string, reason?: string): Promise<void> {
    await this.transitionStatus(instanceId, 'PAUSED', {
      lastError: reason ?? null,
      reason: reason ?? 'manual_pause',
    });
  }

  async resumeInstance(instanceId: string): Promise<void> {
    const entry = this.instances.get(instanceId);
    if (entry?.socket) {
      await this.transitionStatus(instanceId, 'CONNECTED', { lastError: null, reason: 'resumed' });
    } else {
      await this.connectInstance(instanceId, 'session');
    }
  }

  async stopAndDeleteInstance(instanceId: string): Promise<boolean> {
    const entry = this.instances.get(instanceId);
    if (entry) {
      entry.stopping = true;
      this.clearTimers(entry);
      if (entry.socket) {
        try {
          await entry.socket.logout();
        } catch {
          try {
            entry.socket.end();
          } catch {
            // ignora
          }
        }
      }
      this.instances.delete(instanceId);
    }
    this.emit('deleted', { instanceId });
    return this.repo.deleteInstance(instanceId);
  }

  async shutdownAll(): Promise<void> {
    for (const [, entry] of this.instances) {
      entry.stopping = true;
      this.clearTimers(entry);
      try {
        entry.socket?.end();
      } catch {
        // ignora
      }
    }
    this.instances.clear();
  }

  // ---------------- Operações de Mensagem ----------------

  private requireSocket(instanceId: string): SocketLike {
    const sock = this.instances.get(instanceId)?.socket;
    if (!sock) {
      throw new Error('Socket da instância não está conectado');
    }
    return sock;
  }

  async sendPresence(instanceId: string, phone: string, presence: 'composing' | 'paused'): Promise<void> {
    const sock = this.instances.get(instanceId)?.socket;
    if (!sock) return;
    await sock.sendPresenceUpdate(presence, toWhatsAppJid(phone)).catch(() => undefined);
  }

  async checkPhoneExists(instanceId: string, phone: string): Promise<{ exists: boolean; jid: string | null }> {
    const sock = this.requireSocket(instanceId);
    const jid = toWhatsAppJid(phone);
    const res = await sock.onWhatsApp(jid);
    const first = res?.[0];
    return { exists: Boolean(first?.exists), jid: first?.jid ?? null };
  }

  async markMessageAsRead(instanceId: string, phone: string, messageId: string): Promise<void> {
    const sock = this.requireSocket(instanceId);
    const remoteJid = toWhatsAppJid(phone);
    await sock.readMessages([{ remoteJid, id: messageId }]);
  }

  async sendQueuedJob(job: QueuedJobRecord): Promise<string> {
    const res = await this.sendQueuedJobDetailed(job);
    return res.waMessageId;
  }

  async sendQueuedJobDetailed(job: QueuedJobRecord): Promise<{ waMessageId: string; viaFallback?: boolean }> {
    const sock = this.requireSocket(job.instance_id);
    const targetJid = toWhatsAppJid(job.phone);

    // Para conversas individuais, valida existência antes de disparar (captura números inexistentes no UC-21)
    if (targetJid.endsWith('@s.whatsapp.net')) {
      const check = await sock.onWhatsApp(targetJid);
      if (!check?.[0]?.exists) {
        throw new Error('NUMBER_NOT_ON_WHATSAPP');
      }
    }

    const payload = job.payload;
    const options: Record<string, unknown> = {};
    if (typeof payload.quotedMessageId === 'string' && payload.quotedMessageId.length > 0) {
      options.quoted = {
        key: { remoteJid: targetJid, id: payload.quotedMessageId },
        message: { conversation: '' },
      };
    }

    let sentMsg: WAMessage | undefined;

    if (job.type === 'text') {
      sentMsg = await sock.sendMessage(
        targetJid,
        { text: String(payload.message ?? '') },
        options
      );
    } else if (job.type === 'image') {
      const media = await resolveOutboundMedia(String(payload.image ?? ''));
      sentMsg = await sock.sendMessage(
        targetJid,
        {
          image: media.buffer,
          ...(payload.caption ? { caption: String(payload.caption) } : {}),
          ...(media.mimeType ? { mimetype: media.mimeType } : {}),
        },
        options
      );
    } else if (job.type === 'document') {
      const media = await resolveOutboundMedia(String(payload.document ?? ''));
      sentMsg = await sock.sendMessage(
        targetJid,
        {
          document: media.buffer,
          fileName: String(payload.fileName ?? 'documento'),
          mimetype: media.mimeType ?? 'application/pdf',
          ...(payload.caption ? { caption: String(payload.caption) } : {}),
        },
        options
      );
    } else if (job.type === 'audio') {
      const media = await resolveOutboundMedia(String(payload.audio ?? ''));
      const ptt = Boolean(payload.ptt);
      const audioBuffer = ptt ? await convertToOggOpus(media.buffer) : media.buffer;
      const mimetype = ptt ? 'audio/ogg; codecs=opus' : media.mimeType ?? 'audio/mpeg';
      sentMsg = await sock.sendMessage(
        targetJid,
        {
          audio: audioBuffer,
          ptt,
          mimetype,
        },
        options
      );
    } else if (job.type === 'video') {
      const media = await resolveOutboundMedia(String(payload.video ?? ''));
      sentMsg = await sock.sendMessage(
        targetJid,
        {
          video: media.buffer,
          mimetype: media.mimeType ?? 'video/mp4',
          ...(payload.caption ? { caption: String(payload.caption) } : {}),
        },
        options
      );
    } else if (job.type === 'location') {
      sentMsg = await sock.sendMessage(
        targetJid,
        {
          location: {
            degreesLatitude: Number(payload.lat),
            degreesLongitude: Number(payload.lng),
            ...(payload.title ? { name: String(payload.title) } : {}),
            ...(payload.address ? { address: String(payload.address) } : {}),
          },
        },
        options
      );
    } else if (job.type === 'contact') {
      const name = String(payload.name ?? 'Contato');
      const contactPhone = String(payload.contactPhone ?? '').replace(/\D/g, '');
      const vcard = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${name}`,
        `TEL;type=CELL;type=VOICE;waid=${contactPhone}:+${contactPhone}`,
        'END:VCARD',
      ].join('\n');
      sentMsg = await sock.sendMessage(
        targetJid,
        {
          contacts: {
            displayName: name,
            contacts: [{ vcard }],
          },
        },
        options
      );
    } else if (job.type === 'reaction') {
      sentMsg = await sock.sendMessage(targetJid, {
        react: {
          text: String(payload.reaction ?? ''),
          key: {
            remoteJid: targetJid,
            id: String(payload.messageId ?? ''),
          },
        },
      });
    } else if (
      job.type === 'button_list' ||
      job.type === 'button_actions' ||
      job.type === 'option_list'
    ) {
      const inst = await this.repo.getInstanceById(job.instance_id);
      const res = await sendInteractiveWithFallback({
        instanceId: job.instance_id,
        phone: job.phone,
        jid: targetJid,
        kind: job.type,
        payload,
        buttonsEnabled: inst?.buttons_enabled ?? true,
        sock,
        repo: this.repo,
        quotedOptions: options,
      });
      return { waMessageId: res.waMessageId, viaFallback: res.viaFallback };
    } else {
      throw new Error(`Tipo de mensagem não suportado: ${job.type}`);
    }

    const waMessageId = sentMsg?.key?.id;
    if (!waMessageId) {
      throw new Error('WhatsApp não retornou messageId para a mensagem enviada');
    }
    return { waMessageId };
  }

  // ---------------- Eventos Recebidos ----------------

  private async resolvePhoneFromMessage(sock: SocketLike, msg: WAMessage): Promise<{ phone: string; chatId: string; isGroup: boolean }> {
    const key = msg.key as unknown as {
      remoteJid?: string;
      remoteJidAlt?: string;
      participant?: string;
      participantAlt?: string;
    };
    const chatId = key.remoteJid ?? '';
    const chatDigits = extractDigitsFromJid(chatId) ?? '';
    const isGroup =
      chatId.endsWith('@g.us') ||
      (/^120363\d{10,}$/.test(chatDigits) && !chatId.endsWith('@s.whatsapp.net'));

    if (isGroup) {
      const participantJid = key.participantAlt ?? key.participant ?? '';
      return {
        phone: extractDigitsFromJid(participantJid) ?? chatId,
        chatId,
        isGroup: true,
      };
    }

    // Baileys v7 pode entregar @lid em remoteJid e o PN em remoteJidAlt
    let candidateJid = chatId;
    if (chatId.endsWith('@lid')) {
      if (key.remoteJidAlt) {
        candidateJid = key.remoteJidAlt;
      } else if (sock.signalRepository?.lidMapping?.getPNForLID) {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(chatId);
        if (pn) candidateJid = pn;
      }
    }

    return {
      phone: extractDigitsFromJid(candidateJid) ?? chatId,
      chatId,
      isGroup: false,
    };
  }

  private async handleMessagesUpsert(
    instanceId: string,
    sock: SocketLike,
    event: { messages: WAMessage[]; type: string }
  ): Promise<void> {
    const inst = await this.repo.getInstanceById(instanceId);
    const isAltApi = inst?.api_mode === 'altapi';

    for (const msg of event.messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const remoteJid = msg.key.remoteJid ?? '';
      if (!remoteJid || remoteJid === 'status@broadcast') continue;

      try {
        const { phone, chatId, isGroup } = await this.resolvePhoneFromMessage(sock, msg);
        if (isAltApi && isGroup) continue;

        const waMessageId = msg.key.id ?? '';
        const m = unwrapMessage(msg.message);
        if (!m) continue;
        const unwrappedMsg = m === msg.message ? msg : ({ ...msg, message: m } as WAMessage);

        let type = 'unsupported';
        let text: string | null = null;
        let mediaPayload: { url: string; mime: string; fileName: string; size?: number } | null = null;
        let mediaId: string | null = null;
        let mediaPath: string | null = null;
        let mediaStorage: 'local' | 's3' = 'local';
        let mediaSize: number | null = null;

        const nativeButton = extractNativeButtonReply(m);
        if (nativeButton) {
          type = nativeButton.type;
          await this.repo.recordInboundMessage({
            instanceId,
            waMessageId,
            phone,
            chatId,
            type,
          });
          if (isAltApi) {
            await this.emitWebhook(instanceId, 'message.received', chatId, {
              messageId: waMessageId,
              from: phone,
              chatId: isGroup ? chatId : phone,
              senderName: msg.pushName ?? null,
              fromMe: false,
              isGroup,
              type: 'button_reply',
              text: nativeButton.label,
              button: { id: nativeButton.buttonId, text: nativeButton.label },
            });
          } else {
            await this.emitWebhook(instanceId, 'button.reply', chatId, {
              messageId: waMessageId,
              phone,
              buttonId: nativeButton.buttonId,
              label: nativeButton.label,
              viaFallback: false,
            });
          }
          continue;
        }

        if (m.conversation) {
          type = 'text';
          text = m.conversation;
        } else if (m.extendedTextMessage?.text) {
          type = 'text';
          text = m.extendedTextMessage.text;
        } else if (m.imageMessage) {
          type = 'image';
          text = m.imageMessage.caption ?? null;
          const saved = await this.downloadAndSaveMedia(instanceId, unwrappedMsg, m.imageMessage.mimetype, null, isAltApi);
          if (saved) {
            mediaId = saved.mediaId;
            mediaPath = saved.filePath;
            mediaStorage = saved.storage;
            mediaSize = saved.size;
            mediaPayload = { url: saved.url, mime: saved.mimeType, fileName: saved.fileName, size: saved.size };
          }
        } else if (m.audioMessage) {
          type = 'audio';
          const saved = await this.downloadAndSaveMedia(instanceId, unwrappedMsg, m.audioMessage.mimetype, null, isAltApi);
          if (saved) {
            mediaId = saved.mediaId;
            mediaPath = saved.filePath;
            mediaStorage = saved.storage;
            mediaSize = saved.size;
            mediaPayload = { url: saved.url, mime: saved.mimeType, fileName: saved.fileName, size: saved.size };
          }
        } else if (m.videoMessage) {
          type = 'video';
          text = m.videoMessage.caption ?? null;
          const saved = await this.downloadAndSaveMedia(instanceId, unwrappedMsg, m.videoMessage.mimetype, null, isAltApi);
          if (saved) {
            mediaId = saved.mediaId;
            mediaPath = saved.filePath;
            mediaStorage = saved.storage;
            mediaSize = saved.size;
            mediaPayload = { url: saved.url, mime: saved.mimeType, fileName: saved.fileName, size: saved.size };
          }
        } else if (m.documentMessage) {
          type = 'document';
          text = m.documentMessage.caption ?? null;
          const saved = await this.downloadAndSaveMedia(
            instanceId,
            unwrappedMsg,
            m.documentMessage.mimetype,
            m.documentMessage.fileName,
            isAltApi
          );
          if (saved) {
            mediaId = saved.mediaId;
            mediaPath = saved.filePath;
            mediaStorage = saved.storage;
            mediaSize = saved.size;
            mediaPayload = { url: saved.url, mime: saved.mimeType, fileName: saved.fileName, size: saved.size };
          }
        } else if (m.stickerMessage) {
          type = 'sticker';
          const saved = await this.downloadAndSaveMedia(instanceId, unwrappedMsg, m.stickerMessage.mimetype, null, isAltApi);
          if (saved) {
            mediaId = saved.mediaId;
            mediaPath = saved.filePath;
            mediaStorage = saved.storage;
            mediaSize = saved.size;
            mediaPayload = { url: saved.url, mime: saved.mimeType, fileName: saved.fileName, size: saved.size };
          }
        } else if (m.locationMessage) {
          type = 'location';
        } else if (m.contactMessage || m.contactsArrayMessage) {
          type = 'contact';
        } else if (m.reactionMessage) {
          type = 'reaction';
          text = m.reactionMessage.text ?? null;
        }

        if (type === 'unsupported' && !text && !mediaPayload) {
          continue;
        }

        const quotedId =
          m.extendedTextMessage?.contextInfo?.stanzaId ??
          m.imageMessage?.contextInfo?.stanzaId ??
          m.videoMessage?.contextInfo?.stanzaId ??
          m.audioMessage?.contextInfo?.stanzaId ??
          m.documentMessage?.contextInfo?.stanzaId ??
          m.stickerMessage?.contextInfo?.stanzaId ??
          null;

        await this.repo.recordInboundMessage({
          instanceId,
          waMessageId,
          phone,
          chatId,
          type,
          mediaId,
          mediaPath,
          mediaStorage,
          mediaMime: mediaPayload?.mime ?? null,
          mediaFilename: mediaPayload?.fileName ?? null,
          mediaSize,
        });

        // Descadastro automático (UC-16): SAIR / PARAR / STOP
        if (type === 'text' && text && isOptOutKeyword(text)) {
          await this.repo.addOptOut(instanceId, phone);
          await this.emitWebhook(instanceId, 'contact.opted_out', chatId, { phone });
        }

        // Captura de resposta do Plano B (D4 / UC-12 / UC-15)
        if (type === 'text' && text) {
          const activeMenu = await this.repo.getLatestFallbackMenu(instanceId, phone);
          if (activeMenu) {
            const matched = matchFallbackReply(text, activeMenu.options_map);
            if (matched) {
              await this.repo.deleteFallbackMenu(activeMenu.id);
              if (isAltApi) {
                await this.emitWebhook(instanceId, 'message.received', chatId, {
                  messageId: waMessageId,
                  from: phone,
                  chatId: isGroup ? chatId : phone,
                  senderName: msg.pushName ?? null,
                  fromMe: false,
                  isGroup,
                  type: 'button_reply',
                  text: matched.label,
                  button: { id: matched.buttonId, text: matched.label },
                });
              } else {
                await this.emitWebhook(instanceId, 'button.reply', chatId, {
                  messageId: waMessageId,
                  phone,
                  buttonId: matched.buttonId,
                  label: matched.label,
                  viaFallback: true,
                });
              }
              continue;
            }
          }
        }

        const tsSeconds = Number(msg.messageTimestamp ?? Math.floor(Date.now() / 1000));
        if (isAltApi) {
          await this.emitWebhook(instanceId, 'message.received', chatId, {
            messageId: waMessageId,
            from: phone,
            chatId: isGroup ? chatId : phone,
            senderName: msg.pushName ?? null,
            fromMe: false,
            isGroup,
            type,
            text,
            ...(mediaPayload
              ? {
                  media: {
                    url: mediaPayload.url,
                    mimeType: mediaPayload.mime,
                    fileName: mediaPayload.fileName,
                    size: mediaPayload.size ?? 0,
                  },
                }
              : {}),
            ...(quotedId ? { replyTo: quotedId } : {}),
          });
        } else {
          await this.emitWebhook(instanceId, 'message.received', chatId, {
            messageId: waMessageId,
            phone,
            chatId,
            isGroup,
            senderName: msg.pushName ?? null,
            type,
            text,
            media: mediaPayload
              ? { url: mediaPayload.url, mime: mediaPayload.mime, fileName: mediaPayload.fileName }
              : null,
            quoted: quotedId ? { messageId: quotedId } : null,
            timestamp: new Date(tsSeconds * 1000).toISOString(),
          });
        }
      } catch (err) {
        logger.error({ err, instanceId }, 'Erro ao processar mensagem recebida');
      }
    }
  }

  private async downloadAndSaveMedia(
    instanceId: string,
    msg: WAMessage,
    mimeType?: string | null,
    fileName?: string | null,
    permanentPublic = false
  ) {
    try {
      const buffer = (await downloadMediaMessage(msg, 'buffer', {})) as Buffer;
      return await saveInboundMedia({ instanceId, buffer, mimeType, fileName, permanentPublic });
    } catch (err) {
      logger.warn({ err, instanceId }, 'Falha ao baixar mídia recebida do WhatsApp');
      return null;
    }
  }

  private async handleMessagesUpdate(
    instanceId: string,
    updates: Array<{ key: { id?: string | null; remoteJid?: string | null }; update: { status?: number | null } }>
  ): Promise<void> {
    const inst = await this.repo.getInstanceById(instanceId);
    const isAltApi = inst?.api_mode === 'altapi';

    for (const item of updates) {
      const waMessageId = item.key.id;
      const numericStatus = item.update.status;
      if (!waMessageId || numericStatus === undefined || numericStatus === null) continue;

      let mappedStatus: 'DELIVERED' | 'READ' | 'FAILED' | null = null;
      if (numericStatus === 0) mappedStatus = 'FAILED';
      else if (numericStatus === 3) mappedStatus = 'DELIVERED';
      else if (numericStatus === 4 || numericStatus === 5) mappedStatus = 'READ';

      if (!mappedStatus) continue;

      const msgRow = await this.repo.updateMessageStatusByWaId(instanceId, waMessageId, mappedStatus);
      const conversationKey = msgRow?.chat_id ?? item.key.remoteJid ?? '_instance';

      await this.emitWebhook(instanceId, 'message.status', conversationKey, {
        messageId: waMessageId,
        status: isAltApi ? mappedStatus.toLowerCase() : mappedStatus,
      });
    }
  }
}
