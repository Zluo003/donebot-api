-- 292_donebot_mcp_market.sql
-- DoneBot 国内 MCP 市场目录、托管单文件脚本包与运行事件统计

CREATE TABLE IF NOT EXISTS donebot_mcp_market_categories (
    id BIGSERIAL PRIMARY KEY,
    slug VARCHAR(64) NOT NULL UNIQUE,
    name VARCHAR(80) NOT NULL,
    description VARCHAR(240) NOT NULL DEFAULT '',
    icon_key VARCHAR(64) NOT NULL DEFAULT '',
    sort_order INT NOT NULL DEFAULT 0,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO donebot_mcp_market_categories (slug, name, description, icon_key, sort_order, enabled) VALUES
    ('travel', '出行与地图', '地图导航、路线规划、天气查询与周边位置检索', 'map-pin', 10, TRUE),
    ('office', '办公协同', '飞书文档、群聊消息、多维表格与日程协作', 'briefcase', 20, TRUE),
    ('ecommerce', '电商与ERP', '店铺订单、商品管理、采购履约与物流发货', 'shopping-bag', 30, TRUE),
    ('life', '生活服务', '出行票务、快递查询、本地生活与日常工具', 'sparkles', 40, TRUE),
    ('learning', '学习与笔记', '知识库、笔记整理、文献检索与效率管理', 'book-open', 50, TRUE),
    ('media', '自媒体与内容', '内容发布、热点追踪、图文素材与社媒运营', 'megaphone', 60, TRUE),
    ('finance', '金融与查企', '工商查企、财务记账、汇率行情与合规查询', 'landmark', 70, TRUE),
    ('devops', '开发与运维', '代码托管、云资源监控、接口调试与研发工具', 'terminal', 80, TRUE)
ON CONFLICT (slug) DO NOTHING;

CREATE TABLE IF NOT EXISTS donebot_mcp_market_items (
    id UUID PRIMARY KEY,
    slug VARCHAR(64) NOT NULL UNIQUE,
    category_id BIGINT NOT NULL REFERENCES donebot_mcp_market_categories(id),
    name VARCHAR(120) NOT NULL,
    tagline VARCHAR(200) NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    icon_key VARCHAR(64) NOT NULL DEFAULT '',
    icon_url TEXT NOT NULL DEFAULT '',
    source_type VARCHAR(24) NOT NULL DEFAULT 'donebot'
        CHECK (source_type IN ('official', 'donebot')),
    threshold_level VARCHAR(24) NOT NULL DEFAULT 'L1_FREE'
        CHECK (threshold_level IN ('L1_FREE', 'L2_OAUTH', 'L3_BUSINESS')),
    threshold_label VARCHAR(80) NOT NULL DEFAULT '',
    runtime_type VARCHAR(24) NOT NULL DEFAULT 'remote_http'
        CHECK (runtime_type IN ('remote_http', 'managed_bundle', 'dual')),
    version VARCHAR(32) NOT NULL DEFAULT '1.0.0',
    min_client_version VARCHAR(32) NOT NULL DEFAULT '',
    supports_multi_instance BOOLEAN NOT NULL DEFAULT FALSE,
    requires_ip_whitelist BOOLEAN NOT NULL DEFAULT FALSE,
    ip_whitelist_hint TEXT NOT NULL DEFAULT '',
    console_url TEXT NOT NULL DEFAULT '',
    docs_url TEXT NOT NULL DEFAULT '',
    setup_steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    modes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    recommended_bot_slugs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    bundle_code TEXT NOT NULL DEFAULT '',
    bundle_sha256 TEXT NOT NULL DEFAULT '',
    bundle_size BIGINT NOT NULL DEFAULT 0,
    sort_order INT NOT NULL DEFAULT 0,
    status VARCHAR(24) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('published', 'draft', 'disabled')),
    install_count BIGINT NOT NULL DEFAULT 0,
    probe_ok_count BIGINT NOT NULL DEFAULT 0,
    probe_fail_count BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_donebot_mcp_market_items_status_cat
    ON donebot_mcp_market_items(status, category_id, sort_order ASC, install_count DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_donebot_mcp_market_items_threshold
    ON donebot_mcp_market_items(status, threshold_level, source_type);

CREATE TABLE IF NOT EXISTS donebot_mcp_market_events (
    id BIGSERIAL PRIMARY KEY,
    item_id UUID NOT NULL REFERENCES donebot_mcp_market_items(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL DEFAULT 0,
    event_type VARCHAR(32) NOT NULL
        CHECK (event_type IN ('install', 'update', 'uninstall', 'probe_ok', 'probe_fail')),
    version VARCHAR(32) NOT NULL DEFAULT '',
    error_code VARCHAR(80) NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_donebot_mcp_market_events_item
    ON donebot_mcp_market_events(item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_donebot_mcp_market_events_user
    ON donebot_mcp_market_events(user_id, created_at DESC);
