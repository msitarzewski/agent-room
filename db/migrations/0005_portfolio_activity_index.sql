-- +goose Up
CREATE INDEX IF NOT EXISTS events_portfolio_activity_idx
    ON events (occurred_at DESC, cursor DESC)
    WHERE event_type NOT IN ('project.observed', 'agent.observed', 'session.observed');

CREATE INDEX IF NOT EXISTS events_project_activity_idx
    ON events (project_id, occurred_at DESC)
    WHERE event_type NOT IN ('project.observed', 'agent.observed', 'session.observed');

-- +goose Down
DROP INDEX IF EXISTS events_project_activity_idx;
DROP INDEX IF EXISTS events_portfolio_activity_idx;
