package postgres

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/domain"
)

const (
	webhookSubscriptionColumns = `id,project_id,recipient,event_types,url,enabled,version,created_by,created_at,updated_at`
	webhookDeliveryColumns     = `id,subscription_id,event_id,event_type,project_id,recipient,resource_id,resource_version,occurred_at,
		status,attempts,replays,next_attempt_at,last_attempt_at,COALESCE(last_http_status,0),COALESCE(last_error,''),delivered_at,created_at,updated_at`

	// Subscriptions take turns, so a backlog for one unresponsive receiver does
	// not push wakes for the others behind it. Disabled routes are dropped before
	// turns are assigned, so held work is never ranked.
	claimWebhookDeliveriesSQL = `WITH due AS (
			SELECT d.id,row_number() OVER (PARTITION BY d.subscription_id ORDER BY d.next_attempt_at,d.id) AS turn
			FROM webhook_deliveries d
			JOIN webhook_subscriptions s ON s.id=d.subscription_id AND s.enabled
			WHERE d.status IN ('pending','delivering') AND d.next_attempt_at<=now()
		)
		SELECT d.id,d.subscription_id,d.attempts,d.replays,s.url,s.secret_ciphertext,
			d.event_id,d.event_type,d.project_id,d.recipient,d.resource_id,d.resource_version,d.occurred_at,
			COALESCE(r.document->>'status','missing')
		FROM due
		JOIN webhook_deliveries d ON d.id=due.id
		JOIN webhook_subscriptions s ON s.id=d.subscription_id
		LEFT JOIN resources r ON r.project_id=d.project_id AND r.kind=$2 AND r.id=d.resource_id
		WHERE d.status IN ('pending','delivering') AND d.next_attempt_at<=now()
		ORDER BY due.turn,d.next_attempt_at,d.id LIMIT $1 FOR UPDATE OF d SKIP LOCKED`
)

func scanWebhookSubscription(row pgx.Row) (domain.WebhookSubscription, error) {
	var item domain.WebhookSubscription
	err := row.Scan(&item.ID, &item.ProjectID, &item.Recipient, &item.EventTypes, &item.URL, &item.Enabled,
		&item.Version, &item.CreatedBy, &item.CreatedAt, &item.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return item, app.ErrNotFound
	}
	item.CreatedAt, item.UpdatedAt = item.CreatedAt.UTC(), item.UpdatedAt.UTC()
	return item, err
}

func scanWebhookDelivery(row pgx.Row) (domain.WebhookDelivery, error) {
	var item domain.WebhookDelivery
	err := row.Scan(&item.ID, &item.SubscriptionID, &item.EventID, &item.EventType, &item.ProjectID, &item.Recipient,
		&item.ResourceID, &item.Version, &item.OccurredAt, &item.Status, &item.Attempts, &item.Replays, &item.NextAttemptAt,
		&item.LastAttemptAt, &item.LastHTTPStatus, &item.LastError, &item.DeliveredAt, &item.CreatedAt, &item.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return item, app.ErrNotFound
	}
	if item.Status != "pending" && item.Status != "delivering" {
		item.NextAttemptAt = nil
	}
	item.OccurredAt, item.CreatedAt, item.UpdatedAt = item.OccurredAt.UTC(), item.CreatedAt.UTC(), item.UpdatedAt.UTC()
	for _, at := range []*time.Time{item.NextAttemptAt, item.LastAttemptAt, item.DeliveredAt} {
		if at != nil {
			*at = at.UTC()
		}
	}
	return item, err
}

// executeWebhook applies the shared command contract (idempotent replay,
// append-only result, audit) without publishing a project event, because
// subscription details are visible only to webhook operators.
func executeWebhook[T any](ctx context.Context, r *Repository, cmd domain.Command, mutate func(pgx.Tx) (result T, audit any, err error)) (result T, replayed bool, retErr error) {
	defer func() {
		var pgError *pgconn.PgError
		// A unique violation here means an identical command committed first;
		// retrying it returns that command's stored result.
		if errors.As(retErr, &pgError) && (pgError.Code == "40001" || pgError.Code == "23505") {
			retErr = app.ErrVersionConflict
		}
	}()
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return result, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	fingerprint := commandFingerprint(cmd)
	var storedFingerprint, stored []byte
	err = tx.QueryRow(ctx, `SELECT fingerprint,resource FROM command_results
		WHERE project_id=$1 AND idempotency_key=$2`, cmd.ProjectID, cmd.IdempotencyKey).Scan(&storedFingerprint, &stored)
	if err == nil {
		if !equalBytes(storedFingerprint, fingerprint[:]) {
			return result, false, app.ErrIdempotency
		}
		return result, true, json.Unmarshal(stored, &result)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return result, false, err
	}
	result, details, err := mutate(tx)
	if err != nil {
		return result, false, err
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return result, false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO command_results(project_id,idempotency_key,fingerprint,command_id,resource,event,accepted_at)
		VALUES($1,$2,$3,$4,$5,'{}',$6)`, cmd.ProjectID, cmd.IdempotencyKey, fingerprint[:], cmd.ID, raw, cmd.RequestedAt); err != nil {
		return result, false, err
	}
	detailsRaw, err := json.Marshal(details)
	if err != nil {
		return result, false, err
	}
	audit := domain.AuditRecord{
		Base: domain.NewBase(cmd.ID+":audit", cmd.ProjectID, cmd.RequestedAt), ActorID: cmd.ActorID, Action: cmd.Type,
		ResourceType: string(cmd.SubjectType), ResourceID: cmd.SubjectID, CommandID: cmd.ID, Outcome: "accepted",
		RemoteAddr: cmd.RemoteAddr, Details: detailsRaw,
	}
	auditRaw, err := json.Marshal(audit)
	if err != nil {
		return result, false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO audit_records(id,project_id,actor_id,action,resource_type,resource_id,command_id,outcome,remote_addr,details,occurred_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		audit.ID, audit.ProjectID, audit.ActorID, audit.Action, audit.ResourceType, audit.ResourceID, audit.CommandID,
		audit.Outcome, audit.RemoteAddr, audit.Details, audit.CreatedAt); err != nil {
		return result, false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO resources(project_id,kind,id,version,document,created_at,updated_at)
		VALUES($1,$2,$3,1,$4,$5,$5)`, cmd.ProjectID, domain.ResourceAudit, audit.ID, auditRaw, audit.CreatedAt); err != nil {
		return result, false, err
	}
	return result, false, tx.Commit(ctx)
}

func webhookConflict(err error) error {
	var pgError *pgconn.PgError
	if errors.As(err, &pgError) && pgError.ConstraintName == "webhook_subscriptions_enabled_idx" {
		return app.Invalid("an enabled subscription already exists for this recipient and URL")
	}
	return err
}

func (r *Repository) CreateWebhookSubscription(ctx context.Context, cmd domain.Command, item domain.WebhookSubscription, sealed []byte) (domain.WebhookSubscription, bool, error) {
	return executeWebhook(ctx, r, cmd, func(tx pgx.Tx) (domain.WebhookSubscription, any, error) {
		created, err := scanWebhookSubscription(tx.QueryRow(ctx, `INSERT INTO webhook_subscriptions(
			id,project_id,recipient,event_types,url,secret_ciphertext,enabled,version,created_by,created_at,updated_at
		) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING `+webhookSubscriptionColumns,
			item.ID, item.ProjectID, item.Recipient, item.EventTypes, item.URL, sealed, item.Enabled, item.Version,
			item.CreatedBy, item.CreatedAt, item.UpdatedAt))
		return created, map[string]any{"recipient": item.Recipient, "event_types": item.EventTypes}, webhookConflict(err)
	})
}

func (r *Repository) SetWebhookSubscriptionEnabled(ctx context.Context, cmd domain.Command, enabled bool) (domain.WebhookSubscription, bool, error) {
	return executeWebhook(ctx, r, cmd, func(tx pgx.Tx) (domain.WebhookSubscription, any, error) {
		details := map[string]any{"enabled": enabled}
		current, err := scanWebhookSubscription(tx.QueryRow(ctx, `SELECT `+webhookSubscriptionColumns+` FROM webhook_subscriptions
			WHERE project_id=$1 AND id=$2 FOR UPDATE`, cmd.ProjectID, cmd.SubjectID))
		if err != nil {
			return current, nil, err
		}
		if current.Version != cmd.ExpectedVersion {
			return current, nil, app.ErrVersionConflict
		}
		if current.Enabled == enabled {
			return current, details, nil
		}
		updated, err := scanWebhookSubscription(tx.QueryRow(ctx, `UPDATE webhook_subscriptions
			SET enabled=$1,version=version+1,updated_at=$2 WHERE id=$3 RETURNING `+webhookSubscriptionColumns,
			enabled, cmd.RequestedAt, cmd.SubjectID))
		return updated, details, webhookConflict(err)
	})
}

func (r *Repository) WebhookSubscription(ctx context.Context, projectID, id string) (domain.WebhookSubscription, error) {
	return scanWebhookSubscription(r.pool.QueryRow(ctx, `SELECT `+webhookSubscriptionColumns+` FROM webhook_subscriptions
		WHERE project_id=$1 AND id=$2`, projectID, id))
}

func (r *Repository) WebhookSubscriptions(ctx context.Context, projectID string) ([]domain.WebhookSubscription, error) {
	rows, err := r.pool.Query(ctx, `SELECT `+webhookSubscriptionColumns+` FROM webhook_subscriptions
		WHERE project_id=$1 ORDER BY created_at,id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []domain.WebhookSubscription{}
	for rows.Next() {
		item, err := scanWebhookSubscription(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (r *Repository) WebhookDeliveries(ctx context.Context, projectID, subscriptionID string, query app.WebhookDeliveryQuery) (app.WebhookDeliveryPage, error) {
	page := app.WebhookDeliveryPage{Items: []domain.WebhookDelivery{}}
	var before *time.Time
	var beforeID string
	if query.Cursor != "" {
		decoded, err := base64.RawURLEncoding.DecodeString(query.Cursor)
		stamp, id, ok := strings.Cut(string(decoded), "|")
		at, parseErr := time.Parse(time.RFC3339Nano, stamp)
		if err != nil || !ok || parseErr != nil {
			return page, app.Invalid("invalid cursor")
		}
		before, beforeID = &at, id
	}
	rows, err := r.pool.Query(ctx, `SELECT `+webhookDeliveryColumns+` FROM webhook_deliveries
		WHERE project_id=$1 AND subscription_id=$2 AND ($3='' OR status=$3)
		AND ($4::timestamptz IS NULL OR (created_at,id)<($4,$5))
		ORDER BY created_at DESC,id DESC LIMIT $6`, projectID, subscriptionID, query.Status, before, beforeID, query.Limit+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		item, err := scanWebhookDelivery(rows)
		if err != nil {
			return page, err
		}
		page.Items = append(page.Items, item)
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	if len(page.Items) > query.Limit {
		page.Items = page.Items[:query.Limit]
		last := page.Items[query.Limit-1]
		page.NextCursor = base64.RawURLEncoding.EncodeToString([]byte(last.CreatedAt.Format(time.RFC3339Nano) + "|" + last.ID))
	}
	return page, nil
}

func (r *Repository) ReplayWebhookDelivery(ctx context.Context, cmd domain.Command, subscriptionID string) (domain.WebhookDelivery, bool, error) {
	return executeWebhook(ctx, r, cmd, func(tx pgx.Tx) (domain.WebhookDelivery, any, error) {
		subscription, err := scanWebhookSubscription(tx.QueryRow(ctx, `SELECT `+webhookSubscriptionColumns+` FROM webhook_subscriptions
			WHERE project_id=$1 AND id=$2`, cmd.ProjectID, subscriptionID))
		if err != nil {
			return domain.WebhookDelivery{}, nil, err
		}
		current, err := scanWebhookDelivery(tx.QueryRow(ctx, `SELECT `+webhookDeliveryColumns+` FROM webhook_deliveries
			WHERE subscription_id=$1 AND id=$2 FOR UPDATE`, subscriptionID, cmd.SubjectID))
		if err != nil {
			return current, nil, err
		}
		if !subscription.Enabled {
			return current, nil, app.Invalid("enable the subscription before replaying its deliveries")
		}
		if current.Status != "dead" {
			return current, nil, app.Invalid("only dead-lettered deliveries can be replayed")
		}
		replayed, err := scanWebhookDelivery(tx.QueryRow(ctx, `UPDATE webhook_deliveries
			SET status='pending',attempts=0,replays=replays+1,next_attempt_at=now(),
				last_attempt_at=NULL,last_http_status=NULL,last_error=NULL,updated_at=now()
			WHERE id=$1 RETURNING `+webhookDeliveryColumns, current.ID))
		return replayed, map[string]any{
			"subscription_id": subscriptionID, "event_id": current.EventID, "previous_attempts": current.Attempts,
			"previous_http_status": current.LastHTTPStatus, "previous_error": current.LastError,
			"previous_attempted_at": current.LastAttemptAt,
		}, err
	})
}

// enqueueWebhookDeliveries runs in the transaction that writes the event, so
// the subscriptions enabled at that moment decide who is woken, however late
// the outbox publishes. Ingestion cannot create coordination requests, so
// Execute is the only writer of events that wake anyone.
func enqueueWebhookDeliveries(ctx context.Context, tx pgx.Tx, event domain.Event) error {
	wake, ok := domain.DirectedWake(event)
	if !ok {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO webhook_deliveries(
			id,subscription_id,event_id,project_id,event_type,recipient,resource_id,resource_version,occurred_at)
		SELECT 'whdel_'||replace(gen_random_uuid()::text,'-',''),s.id,$1,$2,$3,$4,$5,$6,$7
		FROM webhook_subscriptions s
		WHERE s.project_id=$2 AND s.recipient=$4 AND s.enabled AND $3=ANY(s.event_types)`,
		wake.EventID, wake.ProjectID, wake.EventType, wake.Recipient, wake.ResourceID, wake.Version, wake.OccurredAt)
	return err
}

// DispatchWebhookDeliveries claims due deliveries, sends them outside any
// transaction, and records each outcome. It returns the deliveries it settled
// or rescheduled. Delivery is at least once: an attempt interrupted before its
// outcome is recorded is retried with the same identifiers after its lease.
func (r *Repository) DispatchWebhookDeliveries(ctx context.Context, sender app.WebhookSender, policy app.WebhookRetryPolicy, limit int) ([]domain.WebhookDelivery, error) {
	attempts, settled, err := r.claimWebhookDeliveries(ctx, policy, limit)
	if err != nil {
		return nil, err
	}
	results := make([]domain.WebhookDelivery, len(attempts))
	failures := make([]error, len(attempts))
	var workers sync.WaitGroup
	for index, attempt := range attempts {
		workers.Go(func() {
			// A shutdown lets a claimed attempt finish, bounded by the sender's own
			// timeout, so its real outcome is recorded instead of a false failure.
			detached := context.WithoutCancel(ctx)
			outcome := sender.Deliver(detached, attempt)
			recordCtx, cancel := context.WithTimeout(detached, 5*time.Second)
			defer cancel()
			results[index], failures[index] = r.recordWebhookOutcome(recordCtx, attempt, outcome, policy)
		})
	}
	workers.Wait()
	for index, result := range results {
		if errors.Is(failures[index], app.ErrNotFound) {
			// Another worker owns this delivery now because the lease expired.
			failures[index] = nil
			continue
		}
		if failures[index] == nil {
			settled = append(settled, result)
		}
	}
	return settled, errors.Join(failures...)
}

func (r *Repository) claimWebhookDeliveries(ctx context.Context, policy app.WebhookRetryPolicy, limit int) ([]app.WebhookAttempt, []domain.WebhookDelivery, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rows, err := tx.Query(ctx, claimWebhookDeliveriesSQL, limit, domain.ResourceCoordinationRequest)
	if err != nil {
		return nil, nil, err
	}
	type claim struct {
		attempt        app.WebhookAttempt
		resourceStatus string
	}
	claims, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (claim, error) {
		var item claim
		envelope := &item.attempt.Envelope
		err := row.Scan(&item.attempt.DeliveryID, &item.attempt.Subscription, &item.attempt.Attempt, &item.attempt.Replays, &item.attempt.URL, &item.attempt.SealedSecret,
			&envelope.EventID, &envelope.EventType, &envelope.ProjectID, &envelope.Recipient, &envelope.ResourceID,
			&envelope.Version, &envelope.OccurredAt, &item.resourceStatus)
		envelope.OccurredAt = envelope.OccurredAt.UTC()
		return item, err
	})
	if err != nil {
		return nil, nil, err
	}
	var attempts []app.WebhookAttempt
	var settled []domain.WebhookDelivery
	settle := func(id, status, reason string) error {
		item, err := scanWebhookDelivery(tx.QueryRow(ctx, `UPDATE webhook_deliveries
			SET status=$2,last_http_status=NULL,last_error=$3,updated_at=now() WHERE id=$1 RETURNING `+webhookDeliveryColumns, id, status, reason))
		settled = append(settled, item)
		return err
	}
	for _, item := range claims {
		switch {
		case item.resourceStatus != "open":
			// The work was answered, closed, or cancelled while this waited.
			err = settle(item.attempt.DeliveryID, "skipped", "request is no longer open ("+item.resourceStatus+")")
		case item.attempt.Attempt >= policy.MaxAttempts:
			err = settle(item.attempt.DeliveryID, "dead", "outcome of the final attempt is unknown")
		default:
			item.attempt.Attempt++
			attempts = append(attempts, item.attempt)
			// A row still marked delivering is an expired lease: its latest outcome
			// is unknown, so the one recorded before it no longer applies.
			_, err = tx.Exec(ctx, `UPDATE webhook_deliveries SET status='delivering',attempts=$2,last_attempt_at=now(),
				last_http_status=CASE WHEN status='delivering' THEN NULL ELSE last_http_status END,
				last_error=CASE WHEN status='delivering' THEN NULL ELSE last_error END,
				next_attempt_at=now()+make_interval(secs=>$3),updated_at=now() WHERE id=$1`,
				item.attempt.DeliveryID, item.attempt.Attempt, policy.Lease.Seconds())
		}
		if err != nil {
			return nil, nil, err
		}
	}
	return attempts, settled, tx.Commit(ctx)
}

func (r *Repository) recordWebhookOutcome(ctx context.Context, attempt app.WebhookAttempt, outcome app.WebhookOutcome, policy app.WebhookRetryPolicy) (domain.WebhookDelivery, error) {
	status := "dead"
	switch {
	case outcome.Delivered:
		status = "delivered"
	case outcome.Retryable && attempt.Attempt < policy.MaxAttempts:
		status = "pending"
	}
	// Attempt numbers restart on replay, so only the pair identifies one claim
	// and fences out a worker whose lease already expired.
	return scanWebhookDelivery(r.pool.QueryRow(ctx, `UPDATE webhook_deliveries SET status=$3,
			last_http_status=NULLIF($4,0),last_error=NULLIF($5,''),
			delivered_at=CASE WHEN $3='delivered' THEN now() END,
			next_attempt_at=now()+make_interval(secs=>$6),updated_at=now()
		WHERE id=$1 AND status='delivering' AND attempts=$2 AND replays=$7 RETURNING `+webhookDeliveryColumns,
		attempt.DeliveryID, attempt.Attempt, status, outcome.HTTPStatus, outcome.Error, policy.Backoff(attempt.Attempt).Seconds(), attempt.Replays))
}

// RunWebhookDeliveries dispatches until ctx ends, then returns once attempts in
// flight are recorded. Batches are small and shared between subscriptions, so
// one slow receiver delays the others by about a single send timeout.
func (r *Repository) RunWebhookDeliveries(ctx context.Context, sender app.WebhookSender, policy app.WebhookRetryPolicy, report func(error)) {
	const batch = 4
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			for ctx.Err() == nil {
				settled, err := r.DispatchWebhookDeliveries(ctx, sender, policy, batch)
				for _, item := range settled {
					if item.Status == "dead" {
						report(fmt.Errorf("webhook delivery %s for subscription %s dead-lettered after %d attempts: %s",
							item.ID, item.SubscriptionID, item.Attempts, item.LastError))
					}
				}
				if err != nil && ctx.Err() == nil {
					report(err)
				}
				if err != nil || len(settled) < batch {
					break
				}
			}
		}
	}
}
