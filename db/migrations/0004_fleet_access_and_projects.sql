-- +goose Up
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS fleet_access_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE service_tokens
    ADD COLUMN IF NOT EXISTS project_scope text NOT NULL DEFAULT 'allowlist'
        CHECK (project_scope IN ('allowlist', 'all_except')),
    ADD COLUMN IF NOT EXISTS excluded_project_ids text[] NOT NULL DEFAULT '{}';
