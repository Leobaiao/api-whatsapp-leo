# WhatsApp Gateway — AltAPI v1

Gateway self-hosted multi-instância para WhatsApp baseado em **Node.js 20+**, **TypeScript**, **Express**, **Baileys v7** (versão fixada) e **PostgreSQL 16**.

Substitui provedores externos (WuzAPI e GTI) no **AltDesk** e inclui um sistema completo de **campanhas e envio em massa** com fila anti-ban, aquecimento automático de 5 dias, spintax, variáveis dinâmicas, mídia, botões com Plano B e confirmação de entrega/leitura.

---

## Arquitetura

```mermaid
flowchart LR
  AD["AltDesk / Clientes API"] -->|Bearer / Admin-Token| API["Express API\n(AltAPI v1 + Admin + Campanhas)"]
  UI["Interfaces Web\n(/lab, /campaigns, /docs)"] -->|Admin-Token| API
  API --> Q["Fila Persistente + Anti-Ban\n(message_queue / warmup / opt-out)"]
  Q --> WA["Baileys v7 Sockets\n(sessões AES-256-GCM no Postgres)"]
  WA <--> WPP["WhatsApp"]
  WA --> WH["Webhook Dispatcher\n(HMAC-SHA256 + backoff exponencial)"]
  WH --> AD
  API --> DB[("PostgreSQL 16")]
  API --> MD[("Mídia Local ou S3\n(/media/p/uuid.ext)")]
```

---

## Interfaces Web Disponíveis

| Rota | Descrição | Flag |
|---|---|---|
| `/docs` | **Documentação interativa OpenAPI 3.1 (Scalar)** com *Try it out* e snippets | Sempre ativa |
| `/openapi.json` | Especificação OpenAPI `3.1.0` em JSON (CORS liberado) | Sempre ativa |
| `/campaigns` | Interface de **Campanhas & Envio em Massa** (tema claro/escuro, responsivo) | Sempre ativa |
| `/lab` | Laboratório de instâncias, QR Code, envio de teste, SSE e saúde | `ENABLE_LAB=true` |
| `/lab/altdesk-tests` | Roteiro manual de homologação AltDesk (`UC-01` a `UC-28`) | `ENABLE_LAB=true` |
| `/health` | Healthcheck JSON do serviço | Sempre ativa |

---

## Autenticação Rápida

| Escopo | Rotas | Header |
|---|---|---|
| **AltAPI v1 (Instância)** | `/instance/*`, `/messages/*` | `Authorization: Bearer <INSTANCE_TOKEN>` |
| **AltDesk Superadmin** | `POST/GET/DELETE /admin/instances` | `Authorization: Bearer <ADMIN_TOKEN>` |
| **Admin UI / Campanhas** | `/admin/*` (inclui `/admin/campaigns/*`) | `Admin-Token: <ADMIN_TOKEN>` |

> O `INSTANCE_TOKEN` é exibido **uma única vez** na criação da instância. No banco é salvo apenas o hash SHA-256.

---

## Início Rápido (Local com Docker Compose)

```bash
cp .env.example .env
# Preencha ADMIN_TOKEN, CLIENT_TOKEN, SESSION_SECRET_KEY (64 chars hex) e DATABASE_URL
docker compose up -d --build
```

Verifique:

```bash
curl http://localhost:3000/health
```

Acesse:
- `http://localhost:3000/docs`
- `http://localhost:3000/lab`
- `http://localhost:3000/campaigns`

### Scripts npm

| Comando | Ação |
|---|---|
| `npm run dev` | Sobe em modo watch via `tsx` |
| `npm run typecheck` | Valida tipos (`tsc --noEmit`) |
| `npm test` | Executa a suíte `vitest run` |
| `npm run build` | Compila TypeScript e copia assets (`scripts/copy-assets.mjs`) |
| `npm start` | Executa `dist/index.js` |

---

## Índice da Documentação

- [**AltAPI v1 — Integração AltDesk**](docs/altapi-v1.md): provisionamento, QR Code, envio de texto/mídia/botões, erros padrão e exemplos (`curl`, `PowerShell`, `TypeScript`).
- [**Admin & Campanhas em Massa**](docs/admin-campanhas.md): limites anti-ban, aquecimento de 5 dias, `warmupFactor`/`throttle`, CRUD de campanhas, upload de mídia, spintax, `DELIVERED`/`READ` e CSV.
- [**Webhooks & Validação HMAC-SHA256**](docs/webhooks-hmac.md): envelope AltAPI v1 vs legado, headers, todos os eventos, retentativas exponenciais, idempotência e validação com `timingSafeEqual`.
- [**Operação, Deploy VPS & Troubleshooting**](docs/operacao-vps.md): todas as variáveis de ambiente, Docker + Caddy, CI/CD GitHub Actions, backup/restore Postgres e resolução de problemas comuns.
