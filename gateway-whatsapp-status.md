## O que já foi feito no Gateway

### Fase 1 — Core, Segurança, Fila e Webhooks
- **Infraestrutura & CI/CD:** `Dockerfile` (com `ffmpeg`), `docker-compose.yml` (Postgres 16 + App atrás do Caddy), CI ([ci.yml](.github/workflows/ci.yml)) e CD ([deploy.yml](.github/workflows/deploy.yml)) para branches `teste` e `main`.
- **Baileys v7 fixado:** `@whiskeysockets/baileys` travado em `7.0.0-rc14` (sem `^`), compatível com LIDs (`remoteJidAlt`).
- **Sessões criptografadas (D6):** salvamento no Postgres (`wa_sessions`) com **AES-256-GCM**.
- **Autenticação & LGPD (§6, §11):** `Admin-Token` + `Client-Token` + token por instância em tempo constante (`rotate-token`), rate limit (`20/s` instância, `100/s` IP), logs mascarados (`55119****1234`), `DELETE .../contacts/:telefone` e limpeza automática configurável (`RETENTION_DAYS=30`).
- **Instâncias (§5):** máquina de estados completa, QR texto/PNG base64 (renovação até 5×), código de pareamento e restauração automática após reinício do container.
- **Fila anti-banimento (D5 / §8):** delay aleatório (3–8s), indicador *"Digitando..."*, tetos por minuto/hora/dia/novas conversas, aquecimento de 5 dias (20% → 100% em `first_connected_at`), validação `onWhatsApp` e parada de segurança (`>10%` erro ou sinal de restrição).
- **Webhooks (§9):** outbox persistente ordenada por conversa, HMAC SHA-256 (`X-Gateway-Signature`), `X-Gateway-Delivery`, retentativas (`10s, 1m, 5m, 30m, 2h`) e reenvio manual.

### Fase 2 — Botões com Plano B, Áudio PTT, Mídias Extras e Descadastro
- **Botões e listas isolados (D4 / `src/wa/interactive.ts`):** `POST /send-button-list`, `POST /send-button-actions` (`URL`, `CALL`, `COPY`) e `POST /send-option-list`, com suporte a `fallback: auto | always | never` e interruptor `buttonsEnabled`.
- **Plano B inteligente:** geração automática do texto numerado, tabela `fallback_menus` (expira em 24h) e conversão de respostas (`"2"`, `"1 -"`, `"um"`, ou texto exato da opção) no webhook `button.reply` (`viaFallback: true`), além de extração de cliques nativos (`viaFallback: false`).
- **Áudio PTT e novos envios (§7.3):** `POST /send-audio` com conversão automática via **`ffmpeg`** para `OGG/Opus` quando `ptt: true`, `POST /send-video`, `POST /send-location`, `POST /send-contact` e `POST /send-reaction`.
- **Descadastro (`SAIR` / `PARAR` / `STOP`):** detecção automática na recepção, emissão de `contact.opted_out` e bloqueio `403 OPTED_OUT` (liberando resposta dentro de 24h de nova interação do contato).

### Fase 3 & 4 no Gateway + Painel `/lab`
- **Robô de teste real diário (§12):** agendamento diário (`DAILY_TEST_CRON_HOUR=7`) e execução sob demanda (`POST /admin/daily-tests/run`) para UC-03, UC-11, UC-12, UC-14 e UC-15, com alerta no WhatsApp após 2 dias seguidos de falha em botões.
- **Multi-worker com failover (Fase 4):** locks distribuídos no Postgres (`worker_id`, `worker_lock_until`), heartbeat de renovação, reassunção automática se um worker cair e RPC entre workers via `worker_commands`.
- **Armazenamento S3 (Fase 4):** suporte configurável (`MEDIA_STORAGE=local|s3`) para upload, link assinado e exclusão LGPD em bucket S3 compatível.
- **Painel `/lab` completo:** abas **Eventos ao vivo** (receptor + validação HMAC), **Instâncias** (QR, pareamento, pausar/retomar, toggle `buttonsEnabled`, reiniciar, desconectar), **Enviar** (todos os tipos + seletor de Plano B), **Casos de uso** (checklist UC-01..UC-23 com execução automática e exportação `.md`/`.json`) e **Saúde** (métricas e histórico do robô diário).
- **Guia do AltDesk:** exemplo documentado do adapter e fluxo em [docs/altdesk-adapter-example.md](docs/altdesk-adapter-example.md).


