-- +goose Up
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
    id text PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    recipient text NOT NULL CHECK (recipient <> ''),
    event_types text[] NOT NULL DEFAULT ARRAY['coordination_request.created']::text[]
        CHECK (cardinality(event_types) > 0),
    url text NOT NULL,
    -- AES-256-GCM sealed with a key derived from the daemon session secret.
    secret_ciphertext bytea NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_subscriptions_project_idx
    ON webhook_subscriptions (project_id, created_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_subscriptions_enabled_idx
    ON webhook_subscriptions (project_id, recipient, url) WHERE enabled;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id text PRIMARY KEY,
    subscription_id text NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
    event_id text NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    project_id text NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    event_type text NOT NULL,
    recipient text NOT NULL,
    resource_id text NOT NULL,
    resource_version bigint NOT NULL CHECK (resource_version > 0),
    occurred_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','delivering','delivered','dead','skipped')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    replays integer NOT NULL DEFAULT 0 CHECK (replays >= 0),
    -- While a delivery is in flight this is its lease expiry.
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_attempt_at timestamptz,
    last_http_status integer,
    last_error text,
    delivered_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (subscription_id, event_id)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_dispatch_idx
    ON webhook_deliveries (next_attempt_at, id) WHERE status IN ('pending','delivering');
CREATE INDEX IF NOT EXISTS webhook_deliveries_trace_idx
    ON webhook_deliveries (subscription_id, created_at DESC, id DESC);

-- +goose Down
DROP TABLE IF EXISTS webhook_deliveries;
DROP TABLE IF EXISTS webhook_subscriptions;
