# Operação, Deploy VPS & Troubleshooting

Guia operacional baseado nas variáveis reais de [`src/config/env.ts`](../src/config/env.ts) e na infraestrutura Docker da VPS.

---

## 1. Variáveis de Ambiente

| Variável | Obrigatória | Padrão | Descrição |
|---|---|---|---|
| `NODE_ENV` | Não | `development` | `development`, `test` ou `production` |
| `PORT` | Não | `3000` | Porta interna do Express |
| `PUBLIC_BASE_URL` | Não | `http://localhost:3000` | URL pública usada em `/media/p/...` e no `/openapi.json` |
| `DATABASE_URL` | **Sim** | — | Connection string PostgreSQL 16 |
| `ADMIN_TOKEN` | **Sim** | — | Mínimo 16 chars (usado por `/admin/*`, `/lab`, `/campaigns`) |
| `CLIENT_TOKEN` | **Sim** | — | Mínimo 16 chars (usado na rota legada `/instances/:id/token/:token/*`) |
| `SESSION_SECRET_KEY` | **Sim** | — | **Exatamente 64 chars hex (32 bytes)** para AES-256-GCM das sessões Baileys |
| `MEDIA_SIGNING_SECRET` | Não | `SESSION_SECRET_KEY` | Segredo HMAC para URLs assinadas temporárias (`/media/:fileId`) |
| `MEDIA_STORAGE` | Não | `local` | `local` ou `s3` |
| `MEDIA_DIR` | Não | `./data/media` | Diretório local das mídias (volume Docker `/data/media`) |
| `RETENTION_DAYS` | Não | `30` | Retenção de mensagens e mídias em dias |
| `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_PREFIX` | Não | `us-east-1` / `wa-media` | Necessárias apenas quando `MEDIA_STORAGE=s3` |
| `ENABLE_LAB` | Não | `false` | `true`/`1` habilita `/lab` e `/lab/altdesk-tests` |
| `MULTI_WORKER` | Não | `false` | Habilita coordenação de locks entre múltiplos containers |
| `WORKER_ID` | Não | `worker-1` | Identificador lógico do worker |
| `WORKER_LOCK_TTL_SECONDS` | Não | `30` | TTL do lock em multi-worker (`10–300`) |
| `DAILY_TEST_ENABLED` | Não | `false` | Habilita agendamento automático do robô diário |
| `DAILY_TEST_CRON_HOUR` | Não | `7` | Hora UTC/diária do robô (`0–23`) |
| `DAILY_TEST_INSTANCE_A_ID` / `DAILY_TEST_TARGET_PHONE` / `DAILY_TEST_ALERT_PHONES` | Não | — | Configuração do robô diário |
| `LOG_LEVEL` | Não | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` |

---

## 2. Topologia na VPS (`/opt/api-whatsapp-leo`)

- Containers gerenciados via Docker Compose:
  - `api-whatsapp-leo-app-1` (porta local `127.0.0.1:3010 -> 3000/tcp`)
  - `api-whatsapp-leo-postgres-1` (`postgres:16-alpine`)
- Volume persistente de mídia: `media_data` montado em `/data/media`.
- Proxy reverso **Caddy** (`altapi.altdesk.com.br`) com HTTPS automático Let's Encrypt e limite de payload de `50MB`.
- Deploys automáticos via GitHub Actions (`.github/workflows/ci.yml` e `.github/workflows/deploy.yml`).
  - **Nota de segurança:** `deploy.yml` define `ENABLE_LAB=true` na branch `teste` e `false` na `main` (ajuste conforme necessário). `/docs`, `/openapi.json` e `/campaigns` permanecem ativos independentemente de `ENABLE_LAB`.

---

## 3. Comandos Úteis de Operação (Bash na VPS)

```bash
# Status e logs
cd /opt/api-whatsapp-leo
docker compose ps
docker logs api-whatsapp-leo-app-1 --tail 100 -f

# Reiniciar app (sessões WhatsApp reconectam automaticamente via Postgres)
docker restart api-whatsapp-leo-app-1

# Backup do banco PostgreSQL
docker exec api-whatsapp-leo-postgres-1 pg_dump -U gateway wa_gateway > backup-$(date +%Y%m%d).sql

# Restore do banco PostgreSQL
cat backup-20261230.sql | docker exec -i api-whatsapp-leo-postgres-1 psql -U gateway wa_gateway

# Healthcheck rápido
curl -s https://altapi.altdesk.com.br/health; echo ""
```

---

## 4. Troubleshooting Rápido

| Sintoma | Causa mais provável | Solução |
|---|---|---|
| `401 Unauthorized` em `/lab` ou `/campaigns` | `Admin-Token` local (`.env`) usado na URL da VPS (`.env.vps`) ou vice-versa | Use o `ADMIN_TOKEN` do mesmo ambiente e clique em **Conectar** |
| Campanha "parada" em `RUNNING` com vários `QUEUED` | Limite de aquecimento anti-ban (`newChatsPerDay` no Dia 1 = 20%) | Confira o banner de alerta na tela `/campaigns` (exibe `current/cap`, `%` de aquecimento e horário de retomada) ou ajuste via `PATCH /admin/instances/:id` |
| Imagem/áudio não carrega em outro subdomínio (`ERR_BLOCKED_BY_RESPONSE`) | `Cross-Origin-Resource-Policy: same-origin` | Já corrigido via `helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } })` e headers CORS/CORP em `/media/*` |
| `404` em `/media/p/<uuid>.png` após upload em campanha | Mídia antiga enviada antes da tabela `media_files` existir | Faça novo upload da mídia na campanha |
| `404 Connector not found` no webhook do AltDesk | URL apontando para `api.altdesk.com.br` em vez de `api-teste.altdesk.com.br` (ou conector excluído) | Confira a URL do webhook em `PUT /instance/webhook` |
| Webhook sempre retorna `401` | Validação esperando `sha256=` no modo `altapi` | No modo `altapi`, `X-AltApi-Signature` contém apenas o hex puro (sem prefixo `sha256=`) |
| `500` em `/admin/campaigns/:id/start` | Conflito de inferência de tipo em parâmetro `$N` no Postgres | Resolvido com cast explícito `$2::varchar` em `updateCampaignStatus` |
