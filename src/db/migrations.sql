CREATE TABLE IF NOT EXISTS instances (
    id UUID PRIMARY KEY,
    token_hash VARCHAR(64) NOT NULL,
    name VARCHAR(100) NOT NULL,
    api_mode VARCHAR(20) NOT NULL DEFAULT 'zapi',
    metadata JSONB,
    status VARCHAR(20) NOT NULL DEFAULT 'CREATED',
    phone VARCHAR(30),
    webhook_url TEXT,
    webhook_secret VARCHAR(128),
    webhook_events JSONB,
    buttons_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    limits JSONB NOT NULL DEFAULT '{"minDelay":3,"maxDelay":8,"perMinute":15,"perHour":200,"perDay":1000,"newChatsPerDay":50,"typingIndicator":true}',
    last_error TEXT,
    first_connected_at TIMESTAMPTZ,
    connected_since TIMESTAMPTZ,
    worker_id VARCHAR(64),
    worker_lock_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE instances ADD COLUMN IF NOT EXISTS api_mode VARCHAR(20) NOT NULL DEFAULT 'zapi';
ALTER TABLE instances ADD COLUMN IF NOT EXISTS metadata JSONB;
CREATE INDEX IF NOT EXISTS idx_instances_token_hash ON instances (token_hash);

CREATE TABLE IF NOT EXISTS wa_sessions (
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    key_id VARCHAR(255) NOT NULL,
    encrypted_data TEXT NOT NULL,
    iv VARCHAR(32) NOT NULL,
    auth_tag VARCHAR(32) NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (instance_id, key_id)
);

CREATE TABLE IF NOT EXISTS message_queue (
    id UUID PRIMARY KEY,
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    phone VARCHAR(50) NOT NULL,
    type VARCHAR(30) NOT NULL,
    payload JSONB NOT NULL,
    client_ref VARCHAR(100),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    attempts INT NOT NULL DEFAULT 0,
    error_message TEXT,
    scheduled_for TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_queue_instance_pending
    ON message_queue (instance_id, scheduled_for, created_at)
    WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS messages (
    id UUID PRIMARY KEY,
    instance_id UUID NOT NULL,
    wa_message_id VARCHAR(128),
    queue_id UUID REFERENCES message_queue(id) ON DELETE SET NULL,
    phone VARCHAR(50) NOT NULL,
    chat_id VARCHAR(80) NOT NULL,
    direction VARCHAR(10) NOT NULL,
    type VARCHAR(30) NOT NULL,
    status VARCHAR(20) NOT NULL,
    error_message TEXT,
    media_id UUID,
    media_path TEXT,
    media_storage VARCHAR(20) NOT NULL DEFAULT 'local',
    media_mime VARCHAR(120),
    media_filename VARCHAR(255),
    media_size BIGINT,
    client_ref VARCHAR(100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_storage VARCHAR(20) NOT NULL DEFAULT 'local';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_size BIGINT;

CREATE INDEX IF NOT EXISTS idx_messages_wa_id
    ON messages (instance_id, wa_message_id);

CREATE INDEX IF NOT EXISTS idx_messages_phone
    ON messages (instance_id, phone, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_retention
    ON messages (created_at);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id UUID PRIMARY KEY,
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    conversation_key VARCHAR(80) NOT NULL,
    event VARCHAR(40) NOT NULL,
    url TEXT NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    attempts INT NOT NULL DEFAULT 0,
    last_status_code INT,
    last_error TEXT,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    delivered_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_webhook_pending
    ON webhook_deliveries (next_retry_at, created_at)
    WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_webhook_conv_order
    ON webhook_deliveries (instance_id, conversation_key, created_at)
    WHERE status IN ('PENDING', 'PROCESSING');

-- Fase 2: Botões com Plano B e Descadastro
CREATE TABLE IF NOT EXISTS fallback_menus (
    id UUID PRIMARY KEY,
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    phone VARCHAR(50) NOT NULL,
    options_map JSONB NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fallback_menus_lookup
    ON fallback_menus (instance_id, phone, created_at DESC);

CREATE TABLE IF NOT EXISTS opt_outs (
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    phone VARCHAR(50) NOT NULL,
    opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (instance_id, phone)
);

-- Fase 3: Robô de teste real diário (§12)
CREATE TABLE IF NOT EXISTS daily_test_runs (
    id UUID PRIMARY KEY,
    run_date DATE NOT NULL,
    instance_id UUID NOT NULL,
    target_phone VARCHAR(50) NOT NULL,
    uc03_ok BOOLEAN NOT NULL,
    uc11_ok BOOLEAN NOT NULL,
    uc12_ok BOOLEAN NOT NULL,
    uc14_ok BOOLEAN NOT NULL,
    uc15_ok BOOLEAN NOT NULL,
    buttons_failed BOOLEAN NOT NULL,
    alert_sent BOOLEAN NOT NULL DEFAULT FALSE,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_daily_test_runs_date
    ON daily_test_runs (run_date DESC, created_at DESC);

-- Fase 4: Coordenação RPC leve entre workers via Postgres
CREATE TABLE IF NOT EXISTS worker_commands (
    id UUID PRIMARY KEY,
    target_worker_id VARCHAR(64) NOT NULL,
    instance_id UUID NOT NULL,
    command VARCHAR(40) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING', -- PENDING, DONE, ERROR
    result JSONB,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_worker_commands_pending
    ON worker_commands (target_worker_id, created_at ASC)
    WHERE status = 'PENDING';

-- Sistema de Campanhas / Envio em Massa
CREATE TABLE IF NOT EXISTS campaigns (
    id UUID PRIMARY KEY,
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT', -- DRAFT, SCHEDULED, RUNNING, PAUSED, COMPLETED, CANCELLED
    message_type VARCHAR(20) NOT NULL DEFAULT 'text', -- text, image, document, video, audio
    template_text TEXT NOT NULL DEFAULT '',
    media_url TEXT,
    media_mime VARCHAR(120),
    media_filename VARCHAR(255),
    buttons JSONB NOT NULL DEFAULT '[]'::jsonb,
    min_delay_sec INT NOT NULL DEFAULT 5,
    max_delay_sec INT NOT NULL DEFAULT 15,
    scheduled_at TIMESTAMPTZ,
    window_start VARCHAR(5),
    window_end VARCHAR(5),
    timezone VARCHAR(64) NOT NULL DEFAULT 'America/Sao_Paulo',
    respect_opt_out BOOLEAN NOT NULL DEFAULT TRUE,
    next_dispatch_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_campaigns_status
    ON campaigns (status, scheduled_at, created_at DESC);

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS buttons JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS campaign_recipients (
    id UUID PRIMARY KEY,
    campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    phone VARCHAR(50) NOT NULL,
    name VARCHAR(150),
    variables JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING', -- PENDING, QUEUED, SENT, FAILED, SKIPPED_OPTOUT, CANCELLED
    rendered_text TEXT,
    queue_id UUID REFERENCES message_queue(id) ON DELETE SET NULL,
    error_message TEXT,
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_campaign_recipients_pending
    ON campaign_recipients (campaign_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_campaign_recipients_queue
    ON campaign_recipients (queue_id)
    WHERE queue_id IS NOT NULL;

ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS media_files (
    id UUID PRIMARY KEY,
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    media_path TEXT NOT NULL,
    media_storage VARCHAR(20) NOT NULL DEFAULT 'local',
    media_mime VARCHAR(120),
    media_filename VARCHAR(255),
    media_size BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
