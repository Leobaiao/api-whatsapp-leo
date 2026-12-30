/**
 * Especificação OpenAPI 3.1 da API do WhatsApp Gateway (AltAPI v1, Admin, Campanhas e Webhooks).
 * Fonte única servida em GET /openapi.json e renderizada pelo Scalar em GET /docs.
 */
export function buildOpenApiSpec(publicBaseUrl?: string): Record<string, unknown> {
  const servers: Array<{ url: string; description: string }> = [];
  const normalizedBase = publicBaseUrl?.replace(/\/+$/, '');
  if (normalizedBase) {
    servers.push({ url: normalizedBase, description: 'Ambiente atual (PUBLIC_BASE_URL)' });
  }
  const defaults = [
    { url: 'https://altapi.altdesk.com.br', description: 'Produção / Homologação (VPS)' },
    { url: 'http://localhost:3000', description: 'Desenvolvimento local' },
  ];
  for (const s of defaults) {
    if (!servers.some((existing) => existing.url === s.url)) {
      servers.push(s);
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'WhatsApp Gateway — AltAPI v1',
      version: '1.0.0',
      description: [
        'Gateway self-hosted multi-instância de WhatsApp baseado em **Baileys v7** e **PostgreSQL 16**.',
        '',
        '### Autenticação',
        '- **AltAPI v1 (Instância — `/instance/*`, `/messages/*`):** `Authorization: Bearer <INSTANCE_TOKEN>`',
        '- **Admin AltDesk (Provisionamento — `/admin/instances`):** `Authorization: Bearer <ADMIN_TOKEN>`',
        '- **Admin UI / Campanhas (`/admin/*`):** header `Admin-Token: <ADMIN_TOKEN>`',
        '',
        '### Interfaces Web',
        '- [`/lab`](/lab) — Gerenciamento de instâncias, QR Code, envio de teste e eventos SSE',
        '- [`/campaigns`](/campaigns) — Campanhas em massa com variáveis, spintax, mídia, botões e tracking `DELIVERED`/`READ`',
        '- [`/lab/altdesk-tests`](/lab/altdesk-tests) — Roteiro manual de homologação AltDesk (28 UCs)',
        '',
        '### Segurança de Webhooks (HMAC-SHA256)',
        '- Instâncias `altapi` enviam `X-AltApi-Signature: <hex>` (**sem** prefixo `sha256=`) sobre o corpo bruto JSON.',
        '- Instâncias legadas (`zapi` / `/lab`) enviam `X-Gateway-Signature: sha256=<hex>`.',
      ].join('\n'),
    },
    servers,
    tags: [
      { name: 'Saúde & Mídia', description: 'Healthcheck e entrega pública de mídias com CORS/CORP cross-origin.' },
      { name: 'AltAPI v1 — Instância', description: 'Conexão por QR Code, status, logout e configuração de webhook (usado pelo AltDesk).' },
      { name: 'AltAPI v1 — Mensagens', description: 'Envio síncrono (aguarda fila até 25s) de texto, mídia e botões com Plano B automático.' },
      { name: 'Admin — Instâncias', description: 'Provisionamento, limites anti-ban, aquecimento, pausa/retomada, métricas e retentativa de webhooks.' },
      { name: 'Campanhas em Massa', description: 'CRUD de campanhas, upload de mídia, preview spintax, agendamento, pausa/cancelamento e exportação CSV.' },
    ],
    components: {
      securitySchemes: {
        AdminTokenHeader: {
          type: 'apiKey',
          in: 'header',
          name: 'Admin-Token',
          description: 'Token administrativo usado pelas interfaces `/lab` e `/campaigns` e chamadas admin diretas.',
        },
        AdminBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'ADMIN_TOKEN no formato Bearer (usado pelo Superadmin do AltDesk em `/admin/instances`).',
        },
        InstanceBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'INSTANCE_TOKEN retornado uma única vez na criação da instância (`POST /admin/instances`).',
        },
      },
      schemas: {
        AltApiError: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: {
                  type: 'string',
                  enum: [
                    'INVALID_NUMBER',
                    'INSTANCE_NOT_CONNECTED',
                    'NUMBER_NOT_ON_WHATSAPP',
                    'MEDIA_DOWNLOAD_FAILED',
                    'RATE_LIMITED',
                    'INTERNAL',
                  ],
                },
                message: { type: 'string' },
              },
              required: ['code', 'message'],
            },
          },
          required: ['error'],
        },
        InstanceLimits: {
          type: 'object',
          properties: {
            minDelay: { type: 'integer', minimum: 1, maximum: 30, example: 3 },
            maxDelay: { type: 'integer', minimum: 1, maximum: 30, example: 8 },
            perMinute: { type: 'integer', minimum: 1, maximum: 30, example: 15 },
            perHour: { type: 'integer', minimum: 1, maximum: 400, example: 200 },
            perDay: { type: 'integer', minimum: 1, maximum: 2000, example: 1000 },
            newChatsPerDay: { type: 'integer', minimum: 1, maximum: 150, example: 50 },
            typingIndicator: { type: 'boolean', example: true },
          },
        },
        InstanceThrottleState: {
          type: 'object',
          nullable: true,
          properties: {
            limitName: { type: 'string', enum: ['perMinute', 'perHour', 'perDay', 'newChatsPerDay'] },
            resumeAt: { type: 'string', format: 'date-time' },
            warmupFactor: { type: 'number', example: 0.2 },
            cap: { type: 'integer', example: 10 },
            current: { type: 'integer', example: 10 },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        AdminInstanceSummary: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            status: {
              type: 'string',
              enum: ['CREATED', 'QR_PENDING', 'CONNECTED', 'RECONNECTING', 'LOGGED_OUT', 'BANNED', 'PAUSED'],
            },
            phone: { type: 'string', nullable: true, example: '5511999999999' },
            webhookUrl: { type: 'string', nullable: true },
            buttonsEnabled: { type: 'boolean' },
            limits: { $ref: '#/components/schemas/InstanceLimits' },
            sentToday: { type: 'integer' },
            queue: { type: 'integer' },
            recentErrorRate: { type: 'number' },
            lastError: { type: 'string', nullable: true },
            firstConnectedAt: { type: 'string', format: 'date-time', nullable: true },
            connectedSince: { type: 'string', format: 'date-time', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
            warmupFactor: { type: 'number', example: 1 },
            throttle: { $ref: '#/components/schemas/InstanceThrottleState' },
          },
        },
        AltApiInstanceStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['disconnected', 'connecting', 'qr', 'connected'] },
            qrCode: { type: 'string', nullable: true, description: 'Data URI PNG base64 quando status=qr.' },
            phone: { type: 'string', nullable: true },
            profileName: { type: 'string', nullable: true },
          },
        },
        CampaignButton: {
          type: 'object',
          properties: {
            label: { type: 'string', maxLength: 60, example: 'Acessar site' },
            value: {
              type: 'string',
              maxLength: 500,
              description: 'URL http(s):// gera botão cta_url; qualquer outro texto gera quick_reply.',
              example: 'https://altdesk.com.br',
            },
          },
          required: ['label', 'value'],
        },
        CampaignCounts: {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            pending: { type: 'integer' },
            queued: { type: 'integer' },
            sent: { type: 'integer', description: 'Inclui SENT, DELIVERED e READ.' },
            delivered: { type: 'integer', description: 'Inclui DELIVERED e READ.' },
            read: { type: 'integer' },
            failed: { type: 'integer' },
            skippedOptout: { type: 'integer' },
            cancelled: { type: 'integer' },
          },
        },
        CampaignWithStats: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            instance_id: { type: 'string', format: 'uuid' },
            instance_name: { type: 'string', nullable: true },
            instance_status: { type: 'string', nullable: true },
            instanceWarmupFactor: { type: 'number' },
            instanceThrottle: { $ref: '#/components/schemas/InstanceThrottleState' },
            name: { type: 'string' },
            status: { type: 'string', enum: ['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED'] },
            message_type: { type: 'string', enum: ['text', 'image', 'document', 'video', 'audio', 'buttons'] },
            template_text: { type: 'string' },
            media_url: { type: 'string', nullable: true },
            buttons: { type: 'array', items: { $ref: '#/components/schemas/CampaignButton' } },
            min_delay_sec: { type: 'integer' },
            max_delay_sec: { type: 'integer' },
            window_start: { type: 'string', nullable: true, example: '08:00' },
            window_end: { type: 'string', nullable: true, example: '18:00' },
            timezone: { type: 'string', example: 'America/Sao_Paulo' },
            respect_opt_out: { type: 'boolean' },
            last_error: { type: 'string', nullable: true },
            counts: { $ref: '#/components/schemas/CampaignCounts' },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        CampaignRecipient: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            phone: { type: 'string' },
            name: { type: 'string', nullable: true },
            variables: { type: 'object', additionalProperties: { type: 'string' } },
            status: {
              type: 'string',
              enum: ['PENDING', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'SKIPPED_OPTOUT', 'CANCELLED'],
            },
            rendered_text: { type: 'string', nullable: true },
            error_message: { type: 'string', nullable: true },
            sent_at: { type: 'string', format: 'date-time', nullable: true },
            delivered_at: { type: 'string', format: 'date-time', nullable: true },
            read_at: { type: 'string', format: 'date-time', nullable: true },
          },
        },
        CreateCampaignRequest: {
          type: 'object',
          required: ['instanceId', 'name', 'recipients'],
          properties: {
            instanceId: { type: 'string', format: 'uuid' },
            name: { type: 'string', maxLength: 150, example: 'Aviso Dezembro' },
            messageType: { type: 'string', enum: ['text', 'image', 'document', 'video', 'audio', 'buttons'], default: 'text' },
            templateText: { type: 'string', example: '{Olá|Oi} {{nome}}, tudo bem?' },
            mediaUrl: { type: 'string', format: 'uri', nullable: true },
            mediaMime: { type: 'string', nullable: true },
            mediaFilename: { type: 'string', nullable: true },
            buttons: { type: 'array', maxItems: 3, items: { $ref: '#/components/schemas/CampaignButton' } },
            minDelaySec: { type: 'integer', minimum: 1, maximum: 600, default: 5 },
            maxDelaySec: { type: 'integer', minimum: 1, maximum: 600, default: 15 },
            scheduledAt: { type: 'string', format: 'date-time', nullable: true },
            windowStart: { type: 'string', pattern: '^\\d{2}:\\d{2}$', nullable: true, example: '08:00' },
            windowEnd: { type: 'string', pattern: '^\\d{2}:\\d{2}$', nullable: true, example: '18:00' },
            timezone: { type: 'string', default: 'America/Sao_Paulo' },
            respectOptOut: { type: 'boolean', default: true },
            startNow: { type: 'boolean', default: false },
            recipients: {
              type: 'array',
              minItems: 1,
              maxItems: 10000,
              items: {
                type: 'object',
                required: ['phone'],
                properties: {
                  phone: { type: 'string', example: '5511999999999' },
                  name: { type: 'string', nullable: true, example: 'Maria' },
                  variables: { type: 'object', additionalProperties: { type: 'string' } },
                },
              },
            },
          },
        },
        WebhookEnvelopeAltApi: {
          type: 'object',
          properties: {
            event: {
              type: 'string',
              enum: [
                'message.received',
                'message.status',
                'instance.status',
                'queue.throttled',
                'contact.opted_out',
              ],
            },
            instanceId: { type: 'string', format: 'uuid' },
            timestamp: { type: 'integer', description: 'Unix timestamp em milissegundos.' },
            data: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Saúde & Mídia'],
          summary: 'Healthcheck do gateway',
          responses: {
            '200': {
              description: 'Serviço operacional.',
              content: {
                'application/json': {
                  example: { ok: true, service: 'whatsapp-gateway', workerId: 'worker-1' },
                },
              },
            },
          },
        },
      },
      '/media/p/{fileWithExt}': {
        get: {
          tags: ['Saúde & Mídia'],
          summary: 'Baixar mídia pública permanente (CORS/CORP cross-origin)',
          description:
            'Serve mídias salvas em `messages` ou `media_files` com headers `Cross-Origin-Resource-Policy: cross-origin` e `Access-Control-Allow-Origin: *`.',
          parameters: [
            { name: 'fileWithExt', in: 'path', required: true, schema: { type: 'string' }, example: '017ef182-1593-4ba8-ab94-a986edc2ddfe.jpg' },
          ],
          responses: {
            '200': { description: 'Arquivo de mídia (binário).' },
            '302': { description: 'Redirect para URL assinada S3 (quando `MEDIA_STORAGE=s3`).' },
            '404': { description: 'Mídia não encontrada.' },
          },
        },
      },
      '/instance/connect': {
        post: {
          tags: ['AltAPI v1 — Instância'],
          summary: 'Iniciar conexão e obter QR Code',
          security: [{ InstanceBearerAuth: [] }],
          responses: {
            '200': {
              description: 'Estado atual e QR Code em base64 (se status=qr).',
              content: {
                'application/json': {
                  example: {
                    status: 'qr',
                    qrCode: 'data:image/png;base64,...',
                    expiresAt: '2026-12-30T03:00:20.000Z',
                  },
                },
              },
            },
            '401': { description: 'Token de instância inválido.' },
          },
        },
      },
      '/instance/status': {
        get: {
          tags: ['AltAPI v1 — Instância'],
          summary: 'Consultar status da instância',
          security: [{ InstanceBearerAuth: [] }],
          responses: {
            '200': {
              description: 'Status atual da sessão WhatsApp.',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiInstanceStatus' } } },
            },
          },
        },
      },
      '/instance/logout': {
        post: {
          tags: ['AltAPI v1 — Instância'],
          summary: 'Desconectar WhatsApp (logout real)',
          security: [{ InstanceBearerAuth: [] }],
          responses: {
            '204': { description: 'Sessão encerrada com sucesso.' },
          },
        },
      },
      '/instance/webhook': {
        get: {
          tags: ['AltAPI v1 — Instância'],
          summary: 'Obter URL e eventos do webhook',
          security: [{ InstanceBearerAuth: [] }],
          responses: {
            '200': {
              description: 'Configuração atual de webhook.',
              content: {
                'application/json': {
                  example: {
                    url: 'https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/altapi-xxx',
                    events: ['message.received', 'message.status', 'instance.status'],
                  },
                },
              },
            },
          },
        },
        put: {
          tags: ['AltAPI v1 — Instância'],
          summary: 'Atualizar webhook da instância',
          security: [{ InstanceBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['url'],
                  properties: {
                    url: { type: 'string', format: 'uri', nullable: true },
                    secret: { type: 'string', minLength: 8, maxLength: 128 },
                    events: { type: 'array', items: { type: 'string' } },
                  },
                },
                example: {
                  url: 'https://api-teste.altdesk.com.br/api/webhooks/whatsapp/altapi/altapi-xxx',
                  secret: 'seu-segredo-hmac-forte',
                  events: ['message.received', 'message.status', 'instance.status'],
                },
              },
            },
          },
          responses: {
            '200': { description: 'Webhook atualizado.' },
            '400': { description: 'Dados inválidos.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiError' } } } },
          },
        },
      },
      '/messages/text': {
        post: {
          tags: ['AltAPI v1 — Mensagens'],
          summary: 'Enviar mensagem de texto',
          security: [{ InstanceBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['to', 'text'],
                  properties: {
                    to: { type: 'string', example: '5511999999999' },
                    text: { type: 'string', maxLength: 4096, example: 'Olá! Recebemos sua mensagem.' },
                    replyTo: { type: 'string', description: 'Opcional: waMessageId citado.' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Mensagem enviada.', content: { 'application/json': { example: { messageId: '3EB0...' } } } },
            '400': { description: 'Número inválido ou sem WhatsApp.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiError' } } } },
            '403': { description: 'Contato em opt-out.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiError' } } } },
            '409': { description: 'Instância desconectada.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiError' } } } },
            '504': { description: 'Timeout aguardando fila anti-ban.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiError' } } } },
          },
        },
      },
      '/messages/media': {
        post: {
          tags: ['AltAPI v1 — Mensagens'],
          summary: 'Enviar imagem, áudio (PTT OGG/Opus), vídeo ou documento',
          security: [{ InstanceBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['to', 'type', 'url'],
                  properties: {
                    to: { type: 'string', example: '5511999999999' },
                    type: { type: 'string', enum: ['image', 'audio', 'video', 'document'] },
                    url: { type: 'string', format: 'uri', example: 'https://exemplo.com/boleto.pdf' },
                    caption: { type: 'string', maxLength: 1024 },
                    fileName: { type: 'string', maxLength: 255, example: 'boleto.pdf' },
                    replyTo: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Mídia enviada.', content: { 'application/json': { example: { messageId: '3EB0...' } } } },
            '400': { description: 'Erro de validação ou download de mídia.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AltApiError' } } } },
            '409': { description: 'Instância desconectada.' },
          },
        },
      },
      '/messages/buttons': {
        post: {
          tags: ['AltAPI v1 — Mensagens'],
          summary: 'Enviar botões interativos (com Plano B numerado automático)',
          security: [{ InstanceBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['to', 'text', 'buttons'],
                  properties: {
                    to: { type: 'string', example: '5511999999999' },
                    text: { type: 'string', example: 'Como podemos ajudar?' },
                    footer: { type: 'string', maxLength: 120, example: 'AltDesk' },
                    buttons: {
                      type: 'array',
                      minItems: 1,
                      maxItems: 3,
                      items: {
                        type: 'object',
                        required: ['id', 'text'],
                        properties: {
                          id: { type: 'string', example: 'suporte' },
                          text: { type: 'string', example: 'Suporte' },
                        },
                      },
                    },
                    replyTo: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Botões enviados (ou fallback textual).',
              content: { 'application/json': { example: { messageId: '3EB0...', fallback: false } } },
            },
          },
        },
      },
      '/admin/instances': {
        post: {
          tags: ['Admin — Instâncias'],
          summary: 'Criar instância (Admin-Token ou Bearer AltAPI v1)',
          description:
            'Retorna o `token` (`INSTANCE_TOKEN`) **uma única vez** na criação (apenas o hash SHA-256 é armazenado). Quando chamado com `Authorization: Bearer <ADMIN_TOKEN>`, cria automaticamente em `api_mode: "altapi"`.',
          security: [{ AdminTokenHeader: [] }, { AdminBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string', example: 'altdesk_empresa_123' },
                    webhookUrl: { type: 'string', format: 'uri', nullable: true },
                    webhookSecret: { type: 'string', minLength: 8, maxLength: 128, nullable: true },
                    webhook: {
                      type: 'object',
                      properties: {
                        url: { type: 'string', format: 'uri' },
                        secret: { type: 'string' },
                        events: { type: 'array', items: { type: 'string' } },
                      },
                    },
                    metadata: { type: 'object', additionalProperties: true },
                    limits: { $ref: '#/components/schemas/InstanceLimits' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Instância criada (inclui `id`/`instanceId`, `token` e `webhookSecret`).' },
            '400': { description: 'Erro de validação.' },
            '401': { description: 'ADMIN_TOKEN inválido.' },
          },
        },
        get: {
          tags: ['Admin — Instâncias'],
          summary: 'Listar instâncias (inclui warmupFactor e throttle no modo Admin-Token)',
          security: [{ AdminTokenHeader: [] }, { AdminBearerAuth: [] }],
          responses: {
            '200': {
              description: 'Lista de instâncias.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      instances: { type: 'array', items: { $ref: '#/components/schemas/AdminInstanceSummary' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/admin/instances/{id}': {
        patch: {
          tags: ['Admin — Instâncias'],
          summary: 'Atualizar nome, botões e limites anti-ban da instância',
          security: [{ AdminTokenHeader: [] }, { AdminBearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    buttonsEnabled: { type: 'boolean' },
                    limits: { $ref: '#/components/schemas/InstanceLimits' },
                  },
                },
                example: { limits: { newChatsPerDay: 150, perMinute: 30, perHour: 400 } },
              },
            },
          },
          responses: {
            '200': { description: 'Instância atualizada.' },
            '404': { description: 'Instância não encontrada.' },
          },
        },
        delete: {
          tags: ['Admin — Instâncias'],
          summary: 'Desconectar e excluir instância definitivamente',
          security: [{ AdminTokenHeader: [] }, { AdminBearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': { description: 'Excluída (`{ deleted: true }` com `Admin-Token`).' },
            '204': { description: 'Excluída de forma idempotente (com `Bearer`).' },
          },
        },
      },
      '/admin/instances/{id}/pause': {
        post: {
          tags: ['Admin — Instâncias'],
          summary: 'Pausar envios da instância',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: { content: { 'application/json': { example: { reason: 'Pausada manualmente' } } } },
          responses: { '200': { description: 'Instância pausada.' } },
        },
      },
      '/admin/instances/{id}/resume': {
        post: {
          tags: ['Admin — Instâncias'],
          summary: 'Retomar envios da instância',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Instância retomada.' } },
        },
      },
      '/admin/metrics': {
        get: {
          tags: ['Admin — Instâncias'],
          summary: 'Métricas de envio, entrega, leitura e taxa de erro por instância',
          security: [{ AdminTokenHeader: [] }],
          responses: { '200': { description: 'Métricas agregadas.' } },
        },
      },
      '/admin/webhooks/failed': {
        get: {
          tags: ['Admin — Instâncias'],
          summary: 'Listar entregas de webhook que esgotaram retentativas',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'instanceId', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Lista de deliveries com status FAILED.' } },
        },
      },
      '/admin/webhooks/{deliveryId}/retry': {
        post: {
          tags: ['Admin — Instâncias'],
          summary: 'Reenfileirar entrega de webhook com falha',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'deliveryId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Webhook recolocado na fila.' }, '404': { description: 'Delivery não encontrado.' } },
        },
      },
      '/admin/daily-tests': {
        get: {
          tags: ['Admin — Instâncias'],
          summary: 'Listar histórico do robô diário de saúde',
          security: [{ AdminTokenHeader: [] }],
          responses: { '200': { description: 'Últimas 30 execuções.' } },
        },
      },
      '/admin/daily-tests/run': {
        post: {
          tags: ['Admin — Instâncias'],
          summary: 'Disparar execução manual do robô diário',
          security: [{ AdminTokenHeader: [] }],
          requestBody: { content: { 'application/json': { example: { instanceId: '<UUID>', targetPhone: '5511999999999' } } } },
          responses: { '200': { description: 'Execução iniciada/concluída.' } },
        },
      },
      '/admin/campaigns': {
        get: {
          tags: ['Campanhas em Massa'],
          summary: 'Listar campanhas com métricas e estado de throttle da instância',
          security: [{ AdminTokenHeader: [] }],
          responses: {
            '200': {
              description: 'Lista de campanhas.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      campaigns: { type: 'array', items: { $ref: '#/components/schemas/CampaignWithStats' } },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          tags: ['Campanhas em Massa'],
          summary: 'Criar campanha (rascunho, agendada ou início imediato)',
          security: [{ AdminTokenHeader: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateCampaignRequest' } } },
          },
          responses: {
            '201': { description: 'Campanha criada (`{ campaign, skippedInvalid }`).' },
            '400': { description: 'Validação falhou ou nenhum destinatário válido.' },
            '404': { description: 'Instância não encontrada.' },
          },
        },
      },
      '/admin/campaigns/preview': {
        post: {
          tags: ['Campanhas em Massa'],
          summary: 'Renderizar preview de variáveis e spintax',
          security: [{ AdminTokenHeader: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: { templateText: '{Olá|Oi} {{nome}}, oferta!', phone: '5511999999999', name: 'Maria' },
              },
            },
          },
          responses: { '200': { description: 'Texto renderizado.', content: { 'application/json': { example: { rendered: 'Olá Maria, oferta!' } } } } },
        },
      },
      '/admin/campaigns/media': {
        post: {
          tags: ['Campanhas em Massa'],
          summary: 'Upload de mídia em base64 para uso em campanhas (URL permanente)',
          security: [{ AdminTokenHeader: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['instanceId', 'fileName', 'mimeType', 'base64'],
                  properties: {
                    instanceId: { type: 'string', format: 'uuid' },
                    fileName: { type: 'string', example: 'banner.png' },
                    mimeType: { type: 'string', example: 'image/png' },
                    base64: { type: 'string', description: 'Data URI ou base64 puro.' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Mídia persistida em `media_files` e disponível em `/media/p/{uuid}.{ext}`.',
              content: {
                'application/json': {
                  example: {
                    url: 'https://altapi.altdesk.com.br/media/p/017ef182-1593-4ba8-ab94-a986edc2ddfe.png',
                    mimeType: 'image/png',
                    fileName: 'banner.png',
                    size: 48210,
                  },
                },
              },
            },
          },
        },
      },
      '/admin/campaigns/{id}': {
        get: {
          tags: ['Campanhas em Massa'],
          summary: 'Obter detalhes da campanha e lista de destinatários',
          security: [{ AdminTokenHeader: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['ALL', 'PENDING', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'SKIPPED_OPTOUT', 'CANCELLED'] } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 200, maximum: 5000 } },
          ],
          responses: {
            '200': {
              description: 'Campanha e destinatários.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      campaign: { $ref: '#/components/schemas/CampaignWithStats' },
                      recipients: { type: 'array', items: { $ref: '#/components/schemas/CampaignRecipient' } },
                    },
                  },
                },
              },
            },
            '404': { description: 'Campanha não encontrada.' },
          },
        },
        delete: {
          tags: ['Campanhas em Massa'],
          summary: 'Excluir campanha (cancela envios pendentes antes se estiver RUNNING)',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Excluída (`{ ok: true }`).' } },
        },
      },
      '/admin/campaigns/{id}/start': {
        post: {
          tags: ['Campanhas em Massa'],
          summary: 'Iniciar ou retomar campanha',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Campanha iniciada/retomada.' }, '409': { description: 'Campanha já finalizada.' } },
        },
      },
      '/admin/campaigns/{id}/pause': {
        post: {
          tags: ['Campanhas em Massa'],
          summary: 'Pausar campanha em andamento ou agendada',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Campanha pausada.' } },
        },
      },
      '/admin/campaigns/{id}/cancel': {
        post: {
          tags: ['Campanhas em Massa'],
          summary: 'Cancelar campanha e remover itens PENDING da fila',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Campanha cancelada.' } },
        },
      },
      '/admin/campaigns/{id}/export.csv': {
        get: {
          tags: ['Campanhas em Massa'],
          summary: 'Exportar resultados da campanha em CSV (inclui sent_at, delivered_at e read_at)',
          security: [{ AdminTokenHeader: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': {
              description: 'Arquivo CSV UTF-8 com BOM, separado por `;`.',
              content: { 'text/csv': { schema: { type: 'string' } } },
            },
          },
        },
      },
    },
    webhooks: {
      'message.received': {
        post: {
          summary: 'Mensagem recebida (texto, mídia, sticker ou button_reply)',
          description:
            'Enviado com headers `X-AltApi-Event: message.received`, `X-AltApi-Signature: <hmac-sha256-hex>` e `X-Gateway-Delivery: <uuid>`. Mensagens de grupo e `status@broadcast` são ignoradas em instâncias `altapi`.',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookEnvelopeAltApi' },
                example: {
                  event: 'message.received',
                  instanceId: 'bac7c954-8f34-4add-ac99-c0652287f234',
                  timestamp: 1798570000000,
                  data: {
                    messageId: 'ACFA04C19A15B93EA98E4C3F2D20231C',
                    from: '5511999999999',
                    chatId: '5511999999999',
                    senderName: 'Maria',
                    fromMe: false,
                    isGroup: false,
                    type: 'text',
                    text: 'Olá, preciso de ajuda!',
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Evento recebido com sucesso.' } },
        },
      },
      'message.status': {
        post: {
          summary: 'Atualização de status de mensagem (sent, delivered, read, failed)',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookEnvelopeAltApi' },
                example: {
                  event: 'message.status',
                  instanceId: 'bac7c954-8f34-4add-ac99-c0652287f234',
                  timestamp: 1798570005000,
                  data: { messageId: '3EB0...', status: 'read' },
                },
              },
            },
          },
          responses: { '200': { description: 'Evento recebido com sucesso.' } },
        },
      },
      'instance.status': {
        post: {
          summary: 'Mudança de estado da conexão da instância',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookEnvelopeAltApi' },
                example: {
                  event: 'instance.status',
                  instanceId: 'bac7c954-8f34-4add-ac99-c0652287f234',
                  timestamp: 1798570010000,
                  data: { status: 'disconnected', reason: 'logged_out', phone: '5511999999999' },
                },
              },
            },
          },
          responses: { '200': { description: 'Evento recebido com sucesso.' } },
        },
      },
      'queue.throttled': {
        post: {
          summary: 'Fila pausada temporariamente por limite anti-ban / aquecimento',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookEnvelopeAltApi' },
                example: {
                  event: 'queue.throttled',
                  instanceId: 'bac7c954-8f34-4add-ac99-c0652287f234',
                  timestamp: 1798570015000,
                  data: { limit: 'newChatsPerDay', resumeAt: '2026-12-31T00:00:00.000Z' },
                },
              },
            },
          },
          responses: { '200': { description: 'Evento recebido com sucesso.' } },
        },
      },
      'contact.opted_out': {
        post: {
          summary: 'Contato solicitou descadastro (SAIR / PARAR / STOP)',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookEnvelopeAltApi' },
                example: {
                  event: 'contact.opted_out',
                  instanceId: 'bac7c954-8f34-4add-ac99-c0652287f234',
                  timestamp: 1798570020000,
                  data: { phone: '5511999999999' },
                },
              },
            },
          },
          responses: { '200': { description: 'Evento recebido com sucesso.' } },
        },
      },
    },
  };
}
