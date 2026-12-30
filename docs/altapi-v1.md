# AltAPI v1 — Guia de Integração

Contrato principal utilizado pelo **AltDesk** (e qualquer integração dedicada por instância).

- **Base URL (produção/homologação):** `https://altapi.altdesk.com.br`
- **Base URL (local):** `http://localhost:3000`
- **Spec interativa:** [`/docs`](/docs) · [`/openapi.json`](/openapi.json)

---

## 1. Provisionamento de Instâncias (Admin)

Quando chamado com `Authorization: Bearer <ADMIN_TOKEN>`, o gateway opera em **`api_mode: "altapi"`** (envelope de webhooks AltAPI v1 e respostas no contrato simplificado).

### Criar instância — `POST /admin/instances`

**curl (Bash)**
```bash
curl -X POST https://altapi.altdesk.com.br/admin/instances \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "altdesk_empresa_123",
    "webhook": {
      "url": "https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/altapi-empresa-123",
      "secret": "<WEBHOOK_SECRET>",
      "events": ["message.received", "message.status", "instance.status"]
    },
    "metadata": { "tenantId": "123" }
  }'
```

**PowerShell (Windows)**
```powershell
$headers = @{ "Authorization" = "Bearer <ADMIN_TOKEN>" }
$body = @{
  name = "altdesk_empresa_123"
  webhook = @{
    url    = "https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/altapi-empresa-123"
    secret = "<WEBHOOK_SECRET>"
    events = @("message.received", "message.status", "instance.status")
  }
} | ConvertTo-Json -Depth 4

Invoke-RestMethod -Method Post -Uri "https://altapi.altdesk.com.br/admin/instances" `
  -Headers $headers -ContentType "application/json" -Body $body
```

**TypeScript / Node.js (`fetch`)**
```ts
const res = await fetch('https://altapi.altdesk.com.br/admin/instances', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.ALTAPI_ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    name: 'altdesk_empresa_123',
    webhook: {
      url: 'https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/altapi-empresa-123',
      secret: process.env.WEBHOOK_SECRET,
      events: ['message.received', 'message.status', 'instance.status'],
    },
  }),
});
const { instanceId, token } = await res.json();
// Salve `token` (INSTANCE_TOKEN) agora — ele não é exibido novamente!
```

### Listar e excluir instâncias
- `GET /admin/instances` (com `Bearer <ADMIN_TOKEN>`) → retorna array simplificado `[{ instanceId, name, status, phone, metadata, createdAt }]`.
- `DELETE /admin/instances/:id` (com `Bearer <ADMIN_TOKEN>`) → logout + remoção **idempotente** (`HTTP 204`).

---

## 2. Ciclo de Conexão da Instância (`/instance/*`)

Todas as rotas abaixo exigem **`Authorization: Bearer <INSTANCE_TOKEN>`**.

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/instance/connect` | Inicia sessão Baileys e retorna `{ status, qrCode, expiresAt }` (`qrCode` é data URI PNG base64). |
| `GET` | `/instance/status` | Retorna `{ status: "disconnected" \| "connecting" \| "qr" \| "connected", qrCode, phone, profileName }`. |
| `POST` | `/instance/logout` | Faz logout real no WhatsApp e remove o aparelho de *Aparelhos conectados* (`HTTP 204`). |
| `GET` | `/instance/webhook` | Retorna `{ url, events }`. |
| `PUT` | `/instance/webhook` | Atualiza `{ url, secret?, events? }`. |

**Exemplo — Obter QR Code (`curl`)**
```bash
curl -X POST https://altapi.altdesk.com.br/instance/connect \
  -H "Authorization: Bearer <INSTANCE_TOKEN>"
```

**Exemplo — Consultar status (`PowerShell`)**
```powershell
$h = @{ "Authorization" = "Bearer <INSTANCE_TOKEN>" }
Invoke-RestMethod -Uri "https://altapi.altdesk.com.br/instance/status" -Headers $h
```

---

## 3. Envio de Mensagens (`/messages/*`)

Todas as rotas `/messages/*`:
- Exigem **`Authorization: Bearer <INSTANCE_TOKEN>`**.
- Respeitam automaticamente `opt_outs` (`SAIR` / `PARAR` / `STOP`), limites anti-ban e aquecimento.
- Aguardam até **25 segundos** a execução na fila e retornam **`200 { messageId }`** (ou erro estruturado).
- Validam existência do número no WhatsApp antes de disparar (`onWhatsApp`).

### Texto — `POST /messages/text`

```bash
curl -X POST https://altapi.altdesk.com.br/messages/text \
  -H "Authorization: Bearer <INSTANCE_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "to": "5511999999999",
    "text": "Olá! Recebemos seu chamado.",
    "replyTo": "ACC4EC6611F04CD119FF6381CFCEEB8B"
  }'
```

### Mídia — `POST /messages/media`

Tipos aceitos: `image`, `audio` (convertido automaticamente para **OGG/Opus PTT** via `ffmpeg`), `video`, `document`.

```ts
await fetch('https://altapi.altdesk.com.br/messages/media', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${instanceToken}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    to: '5511999999999',
    type: 'document',
    url: 'https://api-teste.altdesk.com.br/uploads/boleto.pdf',
    fileName: 'boleto.pdf',
    caption: 'Segue seu boleto.',
  }),
});
```

> Mídias recebidas pelo WhatsApp são disponibilizadas em URL pública permanente **`/media/p/<uuid>.<ext>`** com headers `Cross-Origin-Resource-Policy: cross-origin` e `Access-Control-Allow-Origin: *` (permite exibição direta em `<img>`, `<audio>` e `<video>` em outros subdomínios).

### Botões Interativos — `POST /messages/buttons`

Aceita de 1 a 3 botões. Se o envio nativo falhar ou `buttonsEnabled=false`, o gateway aciona automaticamente o **Plano B** (texto numerado) e retorna `"fallback": true`. Quando o cliente responde com o número (`"1"`, `"um"` ou label exato), o webhook converte em `message.received` com `type: "button_reply"`.

```powershell
$h = @{ "Authorization" = "Bearer <INSTANCE_TOKEN>" }
$body = @{
  to      = "5511999999999"
  text    = "Como podemos ajudar?"
  footer  = "AltDesk"
  buttons = @(
    @{ id = "suporte"; text = "Suporte" },
    @{ id = "financeiro"; text = "Financeiro" }
  )
} | ConvertTo-Json -Depth 4

Invoke-RestMethod -Method Post -Uri "https://altapi.altdesk.com.br/messages/buttons" `
  -Headers $h -ContentType "application/json; charset=utf-8" -Body $body
```

---

## 4. Tabela de Erros Padrão (`AltApiError`)

```json
{
  "error": {
    "code": "INSTANCE_NOT_CONNECTED",
    "message": "WhatsApp desconectado. Leia o QR Code novamente."
  }
}
```

| HTTP | `error.code` | Causa / Ação recomendada |
|---:|---|---|
| `400` | `INVALID_NUMBER` | Telefone fora do padrão (`10–15` dígitos com DDI) ou payload inválido |
| `400` | `NUMBER_NOT_ON_WHATSAPP` | Número não possui conta WhatsApp ativa |
| `400` | `MEDIA_DOWNLOAD_FAILED` | Gateway não conseguiu baixar a URL de mídia informada |
| `401` | — | Token ausente ou inválido |
| `403` | `RATE_LIMITED` | Contato em opt-out (`SAIR`/`PARAR`) sem interação nas últimas 24h |
| `409` | `INSTANCE_NOT_CONNECTED` | Instância não está em `CONNECTED`; gere novo QR Code |
| `502` | `INTERNAL` | Falha no envio via Baileys / WhatsApp |
| `504` | `RATE_LIMITED` | Timeout aguardando fila anti-ban (a mensagem segue na fila) |
