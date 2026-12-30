# Admin & Campanhas em Massa

Todas as rotas abaixo exigem o header **`Admin-Token: <ADMIN_TOKEN>`**.

- **Interfaces web:** [`/lab`](/lab) (gestão de instâncias) e [`/campaigns`](/campaigns) (envio em massa)
- **Referência interativa:** [`/docs`](/docs)

---

## 1. Limites Anti-Ban e Aquecimento (Warmup)

Cada instância possui limites persistidos em `instances.limits`:

| Campo | Padrão | Mín–Máx | Descrição |
|---|---:|---:|---|
| `minDelay` | `3` | `1–30` | Intervalo mínimo aleatório entre envios (segundos) |
| `maxDelay` | `8` | `minDelay–30` | Intervalo máximo aleatório entre envios (segundos) |
| `perMinute` | `15` | `1–30` | Máximo de mensagens por minuto |
| `perHour` | `200` | `1–400` | Máximo por hora (sujeito ao aquecimento) |
| `perDay` | `1000` | `1–2000` | Máximo por dia UTC (sujeito ao aquecimento) |
| `newChatsPerDay` | `50` | `1–150` | Máximo de **novos contatos** por dia UTC (sujeito ao aquecimento) |
| `typingIndicator` | `true` | boolean | Simula `"Digitando..."` (1–3s) antes de enviar |

### Tabela de Aquecimento de Número Novo

Calculado a partir de `firstConnectedAt`:

| Dia após 1ª conexão | `warmupFactor` | Ex. `newChatsPerDay=50` | Ex. `perDay=1000` |
|---|---:|---:|---:|
| Dia 1 | `0.2` (20%) | `10` novos contatos | `200` msgs |
| Dia 2 | `0.4` (40%) | `20` novos contatos | `400` msgs |
| Dia 3 | `0.6` (60%) | `30` novos contatos | `600` msgs |
| Dia 4 | `0.8` (80%) | `40` novos contatos | `800` msgs |
| Dia 5+ | `1.0` (100%) | `50` novos contatos | `1000` msgs |

### Visibilidade de Bloqueio (`throttle`)
`GET /admin/instances` e `GET /admin/campaigns` retornam:
- `warmupFactor` (`0.2` a `1.0`)
- `throttle`: `null` quando liberado, ou `{ limitName, resumeAt, warmupFactor, cap, current, updatedAt }` quando a fila está aguardando limite/aquecimento.

### Parada de Segurança
A instância é pausada automaticamente (`status = PAUSED`) se:
- Houver `>= 6` falhas recentes, **ou**
- Taxa de erro `> 10%` nos últimos 50 envios (amostra mínima de 10), **ou**
- O WhatsApp retornar erro de restrição (`429`, `403`, `rate-overlimit`, `restricted`, `spam`, `blocked`).

---

## 2. Gestão de Instâncias via Admin API

### Atualizar limites — `PATCH /admin/instances/:id`

**curl (Bash)**
```bash
curl -X PATCH https://altapi.altdesk.com.br/admin/instances/<INSTANCE_ID> \
  -H "Admin-Token: <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{ "limits": { "newChatsPerDay": 150, "perMinute": 30, "perHour": 400 } }'
```

**PowerShell (Windows)**
```powershell
$headers = @{ "Admin-Token" = "<ADMIN_TOKEN>" }
$body = '{"limits":{"newChatsPerDay":150,"perMinute":30,"perHour":400}}'
Invoke-RestMethod -Method Patch `
  -Uri "https://altapi.altdesk.com.br/admin/instances/<INSTANCE_ID>" `
  -Headers $headers -ContentType "application/json" -Body $body
```

### Outros endpoints úteis
- `POST /admin/instances/:id/pause` (`{ reason? }`) — pausa a instância.
- `POST /admin/instances/:id/resume` — retoma a instância.
- `GET /admin/metrics` — enviados, entregues, lidos, falhas, fila e taxa de erro (últimos 50 envios).
- `GET /admin/daily-tests` / `POST /admin/daily-tests/run` — robô diário de saúde.

---

## 3. Campanhas em Massa (`/admin/campaigns`)

### Recursos suportados
- **Formatos:** `buttons` (imagem no topo + texto + até 3 botões), `text`, `image`, `document`, `video`, `audio` (PTT OGG/Opus).
- **Variáveis e Spintax:** `{{nome}}`, `{{telefone}}`, colunas extras do CSV e blocos `{Olá|Oi|Bom dia}` (inclusive aninhados) aplicados em texto e botões.
- **Botões mistos:** conteúdo iniciando com `http://` ou `https://` vira botão de link (`cta_url`); demais textos viram resposta rápida (`quick_reply`).
- **Agendamento & Janela:** `scheduledAt` (ISO 8601) + `windowStart`/`windowEnd` (`HH:MM`, padrão `America/Sao_Paulo`, suporta janela cruzando meia-noite).
- **Opt-out automático:** quando `respectOptOut=true`, contatos em `opt_outs` são marcados como `SKIPPED_OPTOUT`.
- **Confirmação de Entrega e Leitura:** o status de cada destinatário evolui em tempo real (`QUEUED` → `SENT` → `DELIVERED` → `READ` ou `FAILED`), gravando `sent_at`, `delivered_at` e `read_at`.

### Endpoints

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/admin/campaigns` | Lista campanhas com `counts`, `instanceWarmupFactor` e `instanceThrottle` |
| `POST` | `/admin/campaigns` | Cria campanha (`DRAFT`, `SCHEDULED` ou `RUNNING` se `startNow: true`) |
| `POST` | `/admin/campaigns/media` | Upload de mídia em base64 → URL pública permanente `/media/p/<uuid>.<ext>` |
| `POST` | `/admin/campaigns/preview` | Renderiza preview de variáveis e spintax |
| `GET` | `/admin/campaigns/:id` | Detalhes + destinatários (query: `?status=READ&limit=500`) |
| `POST` | `/admin/campaigns/:id/start` | Inicia ou retoma campanha |
| `POST` | `/admin/campaigns/:id/pause` | Pausa campanha `RUNNING` ou `SCHEDULED` |
| `POST` | `/admin/campaigns/:id/cancel` | Cancela campanha e remove itens `PENDING` da `message_queue` |
| `DELETE` | `/admin/campaigns/:id` | Exclui campanha (cancela antes se estiver `RUNNING`) |
| `GET` | `/admin/campaigns/:id/export.csv` | Exporta CSV UTF-8 (`;`) com `sent_at`, `delivered_at`, `read_at` |

### Exemplo — Criar e iniciar campanha com imagem no topo e botões (`TypeScript`)

```ts
const res = await fetch('https://altapi.altdesk.com.br/admin/campaigns', {
  method: 'POST',
  headers: {
    'Admin-Token': process.env.ADMIN_TOKEN!,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    instanceId: '<INSTANCE_ID>',
    name: 'Aviso de Teste',
    messageType: 'buttons',
    mediaUrl: 'https://altapi.altdesk.com.br/media/p/<UUID>.jpg',
    templateText: '{Olá|Oi} {{nome}}, confira nossa novidade!',
    buttons: [
      { label: 'Acessar site', value: 'https://altdesk.com.br' },
      { label: 'Quero saber mais', value: 'quero_saber_mais' },
    ],
    minDelaySec: 5,
    maxDelaySec: 15,
    windowStart: '08:00',
    windowEnd: '18:00',
    respectOptOut: true,
    startNow: true,
    recipients: [
      { phone: '5511999999999', name: 'Maria' },
      { phone: '5511988888888', name: 'João' },
    ],
  }),
});
const { campaign, skippedInvalid } = await res.json();
```
