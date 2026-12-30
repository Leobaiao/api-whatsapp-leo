# Webhooks & Validação HMAC-SHA256

O gateway despacha eventos de forma persistente (tabela `webhook_deliveries`) preservando a ordem por conversa (`conversation_key`) e com retentativa automática.

---

## 1. Headers e Formato de Envelope

> **Atenção à diferença entre os modos:**

| Modo | Header de Evento | Header de Assinatura | Corpo JSON |
|---|---|---|---|
| **`altapi`** (usado pelo AltDesk) | `X-AltApi-Event` | `X-AltApi-Signature: <hex>` (**sem** prefixo `sha256=`) | `{ event, instanceId, timestamp, data }` |
| **`zapi` / `/lab`** (legado) | `X-Gateway-Event` | `X-Gateway-Signature: sha256=<hex>` | Payload direto (`data`) |

Em ambos os modos também é enviado o header **`X-Gateway-Delivery: <uuid>`** para deduplicação de entregas.

---

## 2. Payloads (Envelope AltAPI v1)

### `message.received` (Texto)
```json
{
  "event": "message.received",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570000000,
  "data": {
    "messageId": "ACFA04C19A15B93EA98E4C3F2D20231C",
    "from": "5511999999999",
    "chatId": "5511999999999",
    "senderName": "Maria",
    "fromMe": false,
    "isGroup": false,
    "type": "text",
    "text": "Olá, preciso de ajuda!"
  }
}
```

### `message.received` (Mídia / Documento com legenda)
Wrappers do WhatsApp (`documentWithCaptionMessage`, `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `editedMessage`) são desembrulhados automaticamente. Grupos (`@g.us` e IDs `120363...`), `status@broadcast` e mensagens vazias de protocolo são ignorados em instâncias `altapi`.

```json
{
  "event": "message.received",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570001000,
  "data": {
    "messageId": "ACC4EC6611F04CD119FF6381CFCEEB8B",
    "from": "5511999999999",
    "chatId": "5511999999999",
    "senderName": "Maria",
    "fromMe": false,
    "isGroup": false,
    "type": "document",
    "text": "Segue o comprovante",
    "media": {
      "url": "https://altapi.altdesk.com.br/media/p/bc5d9779-bb98-476f-a92d-3c99a4cd7384.pdf",
      "mimeType": "application/pdf",
      "fileName": "boleto.pdf",
      "size": 84120
    }
  }
}
```

### `message.received` (`button_reply`)
```json
{
  "event": "message.received",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570002000,
  "data": {
    "messageId": "ACA5C4FD41AD25B2057C5040B705E115",
    "from": "5511999999999",
    "chatId": "5511999999999",
    "senderName": "Maria",
    "fromMe": false,
    "isGroup": false,
    "type": "button_reply",
    "text": "Suporte",
    "button": { "id": "suporte", "text": "Suporte" }
  }
}
```

### `message.status`
`status` no modo `altapi` é minúsculo: `"sent"`, `"delivered"`, `"read"` ou `"failed"`.
```json
{
  "event": "message.status",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570005000,
  "data": {
    "messageId": "3EB0...",
    "status": "read"
  }
}
```

### `instance.status`
```json
{
  "event": "instance.status",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570010000,
  "data": {
    "status": "disconnected",
    "reason": "logged_out",
    "phone": "5511999999999"
  }
}
```

### `queue.throttled`
```json
{
  "event": "queue.throttled",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570015000,
  "data": {
    "limit": "newChatsPerDay",
    "resumeAt": "2026-12-31T00:00:00.000Z"
  }
}
```

### `contact.opted_out`
```json
{
  "event": "contact.opted_out",
  "instanceId": "bac7c954-8f34-4add-ac99-c0652287f234",
  "timestamp": 1798570020000,
  "data": { "phone": "5511999999999" }
}
```

---

## 3. Validação HMAC-SHA256 em Tempo Constante

### TypeScript / Node.js
```ts
import crypto from 'node:crypto';

export function verifyAltApiSignature(rawBody: string, secret: string, receivedHex: string): boolean {
  if (!receivedHex || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(receivedHex.replace(/^sha256=/, ''), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
```

### Testando rejeição de assinatura inválida (`curl`)
```bash
curl -i -X POST "https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/<CONNECTOR_ID>" \
  -H "Content-Type: application/json" \
  -H "X-AltApi-Signature: 0000deadbeef" \
  -d '{"event":"message.received","instanceId":"x","timestamp":1765860000000,"data":{"messageId":"fake","from":"5511999999999","type":"text","text":"teste"}}'
# Esperado: HTTP 401
```

### Testando no Windows PowerShell
```powershell
$url = "https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/<CONNECTOR_ID>"
$body = '{"event":"message.received","instanceId":"x","timestamp":1765860000000,"data":{"messageId":"fake","from":"5511999999999","type":"text","text":"teste"}}'
$body | curl.exe -i -s -X POST $url -H "Content-Type: application/json" -H "X-AltApi-Signature: 0000deadbeef" --data-binary "@-"
```

---

## 4. Retentativas e Reenvio Manual

- Timeout por tentativa: **10 segundos**.
- Backoff exponencial em falha de rede ou status não-`2xx`: **`10s` → `1m` → `5m` → `30m` → `2h`** (`WEBHOOK_RETRY_DELAYS_MS`).
- Esgotadas as 5 retentativas, a entrega fica como **`FAILED`**.
- **Idempotência:** o receptor deve deduplicar por `data.messageId` (para `message.received`) ou `X-Gateway-Delivery`.

### Reenfileirar falhas
```bash
# Listar falhas
curl -H "Admin-Token: <ADMIN_TOKEN>" \
  "https://altapi.altdesk.com.br/admin/webhooks/failed"

# Reenviar uma entrega específica
curl -X POST -H "Admin-Token: <ADMIN_TOKEN>" \
  "https://altapi.altdesk.com.br/admin/webhooks/<DELIVERY_ID>/retry"
```
