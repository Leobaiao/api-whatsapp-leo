# Integração com o AltDesk (§10 e §10.1)

Como o AltDesk reside em repositório separado (decisão **D1**), este guia documenta o adapter `backend/src/adapters/gateway.ts` e o fluxo de superadmin descritos em [gateway-whatsapp-definicoes.md](../gateway-whatsapp-definicoes.md).

## 1. Exemplo de Adapter (`backend/src/adapters/gateway.ts`)

```typescript
import crypto from 'node:crypto';

export interface NormalizedInbound {
  externalMessageId: string;
  phone: string;
  chatId: string;
  isGroup: boolean;
  senderName?: string | null;
  type: string;
  text?: string | null;
  mediaUrl?: string | null;
  mediaMime?: string | null;
  buttonId?: string | null;
  viaFallback?: boolean;
  timestamp: string;
}

export function verifyGatewaySignature(rawBody: string, signatureHeader: string, secret: string): boolean {
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader || '', 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function normalizeGatewayWebhook(event: string, payload: Record<string, any>): NormalizedInbound | null {
  if (event === 'message.received') {
    return {
      externalMessageId: payload.messageId,
      phone: payload.phone,
      chatId: payload.chatId,
      isGroup: Boolean(payload.isGroup),
      senderName: payload.senderName ?? null,
      type: payload.type,
      text: payload.text ?? null,
      mediaUrl: payload.media?.url ?? null,
      mediaMime: payload.media?.mime ?? null,
      timestamp: payload.timestamp ?? new Date().toISOString(),
    };
  }

  if (event === 'button.reply') {
    return {
      externalMessageId: payload.messageId,
      phone: payload.phone,
      chatId: `${payload.phone}@s.whatsapp.net`,
      isGroup: false,
      type: 'button_reply',
      text: payload.label ?? payload.buttonId,
      buttonId: payload.buttonId,
      viaFallback: Boolean(payload.viaFallback),
      timestamp: new Date().toISOString(),
    };
  }

  return null;
}
```

## 2. Chamadas do AltDesk para o Gateway

- **Criar instância no Superadmin:** `POST /admin/instances` com `Admin-Token`.
- **Ler QR na tela de Integrações:** `GET /instances/{id}/token/{token}/qr-code/image` com `Client-Token`.
- **Enviar pesquisa ao fechar chamado (UC-22):** `POST /instances/{id}/token/{token}/send-button-list` com `fallback: "auto"`.
- **Migração do GTI (§10.1 / UC-23):** desconectar aparelho no GTI e ler o QR do Gateway no mesmo número.
