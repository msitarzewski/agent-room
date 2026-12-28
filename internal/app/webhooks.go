package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/msitarzewski/agent-room/internal/domain"
)

// WebhookRetryPolicy bounds how long a transient receiver failure is retried
// before a delivery is dead-lettered for operator replay.
type WebhookRetryPolicy struct {
	MaxAttempts int
	BaseDelay   time.Duration
	MaxDelay    time.Duration
	// Lease must exceed the sender timeout. An attempt whose outcome was never
	// recorded becomes claimable again when its lease expires.
	Lease time.Duration
}

// DefaultWebhookRetryPolicy spreads twelve attempts over roughly 2.4 hours.
func DefaultWebhookRetryPolicy() WebhookRetryPolicy {
	return WebhookRetryPolicy{MaxAttempts: 12, BaseDelay: 5 * time.Second, MaxDelay: time.Hour, Lease: 30 * time.Second}
}

// Backoff returns the delay after the given number of completed attempts.
func (p WebhookRetryPolicy) Backoff(attempts int) time.Duration {
	delay := p.BaseDelay
	for ; attempts > 1 && delay < p.MaxDelay; attempts-- {
		delay *= 2
	}
	return min(delay, p.MaxDelay)
}

// WebhookAttempt is one claimed delivery, ready to be signed and sent.
type WebhookAttempt struct {
	DeliveryID   string
	Attempt      int
	Replays      int // Attempt restarts at 1 after each replay.
	URL          string
	SealedSecret []byte
	Subscription string
	Envelope     domain.WebhookEnvelope
}

// WebhookOutcome never carries receiver response content.
type WebhookOutcome struct {
	Delivered  bool
	Retryable  bool
	HTTPStatus int
	Error      string
}

type WebhookSender interface {
	Deliver(context.Context, WebhookAttempt) WebhookOutcome
}

// WebhookGateway owns destination policy and signing secrets.
type WebhookGateway interface {
	// CanonicalDestination validates a URL and returns the one spelling that is
	// stored, so equivalent URLs cannot become separate subscriptions.
	CanonicalDestination(string) (string, error)
	NewSecret(subscriptionID string) (secret string, sealed []byte, err error)
}

type WebhookRepository interface {
	CoordinationRecipientExists(context.Context, string, domain.CoordinationRecipient) (bool, error)
	CreateWebhookSubscription(context.Context, domain.Command, domain.WebhookSubscription, []byte) (domain.WebhookSubscription, bool, error)
	SetWebhookSubscriptionEnabled(context.Context, domain.Command, bool) (domain.WebhookSubscription, bool, error)
	WebhookSubscription(ctx context.Context, projectID, id string) (domain.WebhookSubscription, error)
	WebhookSubscriptions(ctx context.Context, projectID string) ([]domain.WebhookSubscription, error)
	WebhookDeliveries(ctx context.Context, projectID, subscriptionID string, query WebhookDeliveryQuery) (WebhookDeliveryPage, error)
	ReplayWebhookDelivery(ctx context.Context, cmd domain.Command, subscriptionID string) (domain.WebhookDelivery, bool, error)
}

type CreateWebhookInput struct {
	Recipient  string   `json:"recipient"`
	URL        string   `json:"url"`
	EventTypes []string `json:"event_types,omitempty"`
}

// CreatedWebhookSubscription is the only response that carries the signing
// secret, and only on first creation. An idempotent replay omits it.
type CreatedWebhookSubscription struct {
	domain.WebhookSubscription
	Secret string `json:"secret,omitempty"`
}

type WebhookDeliveryQuery struct {
	Status string
	Cursor string
	Limit  int
}

type WebhookDeliveryPage struct {
	Items      []domain.WebhookDelivery `json:"items"`
	NextCursor string                   `json:"next_cursor,omitempty"`
}

var webhookDeliveryStatuses = []string{"pending", "delivering", "delivered", "dead", "skipped"}

// SetWebhooks enables webhook administration. Without a gateway every webhook
// operation fails closed.
func (s *Service) SetWebhooks(gateway WebhookGateway) { s.webhooks = gateway }

// webhookAdmin admits only humans: a service token must not be able to choose
// where the control plane sends requests.
func (s *Service) webhookAdmin(ctx context.Context, actor Actor, projectID, action, resourceType, id, idem string) (WebhookRepository, error) {
	if strings.TrimSpace(projectID) == "" {
		return nil, Invalid("project_id is required")
	}
	if !actor.Human || !actor.Can("webhook:manage") {
		if idem == "" {
			return nil, ErrDenied
		}
		return nil, s.recordRejection(ctx, actor, projectID, action, resourceType, id, idem, ErrDenied)
	}
	repo, ok := s.repo.(WebhookRepository)
	if !ok || s.webhooks == nil {
		return nil, ErrUnsupported
	}
	return repo, nil
}

func (s *Service) webhookCommand(actor Actor, projectID, action string, kind domain.ResourceType, id, idem, remoteAddr string, version int64, input any) domain.Command {
	payload, _ := json.Marshal(struct {
		ActorID string `json:"actor_id"`
		Input   any    `json:"input,omitempty"`
	}{actor.ID, input})
	return domain.Command{
		ID: s.ids.New(), ProjectID: projectID, Type: action + "." + string(kind), SubjectType: kind, SubjectID: id,
		ActorID: actor.ID, ExpectedVersion: version, IdempotencyKey: idem, RequestedAt: s.clock.Now(),
		RemoteAddr: remoteAddr, Payload: payload,
	}
}

// recordWebhookRejection audits refused commands the way other commands do.
func (s *Service) recordWebhookRejection(ctx context.Context, cmd domain.Command, err error) error {
	if err == nil {
		return nil
	}
	return s.recordRejection(ctx, Actor{ID: cmd.ActorID}, cmd.ProjectID, cmd.Type, string(cmd.SubjectType), cmd.SubjectID, cmd.IdempotencyKey, err)
}

func (s *Service) CreateWebhook(ctx context.Context, actor Actor, projectID, idem string, input CreateWebhookInput, remoteAddr string) (CreatedWebhookSubscription, bool, error) {
	// A stable identifier lets a retried create find its original result.
	digest := sha256.Sum256([]byte(strings.Join([]string{projectID, actor.ID, idem}, "\x00")))
	id := "whsub_" + hex.EncodeToString(digest[:16])
	repo, err := s.webhookAdmin(ctx, actor, projectID, "create.webhook_subscription", string(domain.ResourceWebhookSubscription), id, idem)
	if err != nil {
		return CreatedWebhookSubscription{}, false, err
	}
	if input.EventTypes == nil {
		input.EventTypes = []string{domain.WebhookCoordinationCreated}
	}
	if len(input.EventTypes) == 0 {
		return CreatedWebhookSubscription{}, false, Invalid("event_types must name at least one event when present")
	}
	for index, eventType := range input.EventTypes {
		if eventType != domain.WebhookCoordinationCreated {
			return CreatedWebhookSubscription{}, false, Invalid("event_types supports only " + domain.WebhookCoordinationCreated)
		}
		if slices.Contains(input.EventTypes[:index], eventType) {
			return CreatedWebhookSubscription{}, false, Invalid("event_types must be distinct")
		}
	}
	if input.URL, err = s.webhooks.CanonicalDestination(input.URL); err != nil {
		return CreatedWebhookSubscription{}, false, err
	}
	if input.Recipient == "" || len(input.Recipient) > 512 {
		return CreatedWebhookSubscription{}, false, Invalid("recipient must be a bounded agent identifier")
	}
	exists, err := repo.CoordinationRecipientExists(ctx, projectID, domain.CoordinationRecipient{Type: "agent", ID: input.Recipient})
	if err != nil {
		return CreatedWebhookSubscription{}, false, err
	}
	if !exists {
		return CreatedWebhookSubscription{}, false, Invalid("recipient must be an agent registered in this project")
	}
	secret, sealed, err := s.webhooks.NewSecret(id)
	if err != nil {
		return CreatedWebhookSubscription{}, false, err
	}
	cmd := s.webhookCommand(actor, projectID, "create", domain.ResourceWebhookSubscription, id, idem, remoteAddr, 0, input)
	if err := cmd.Validate(); err != nil {
		return CreatedWebhookSubscription{}, false, Invalid(err.Error())
	}
	created, replayed, err := repo.CreateWebhookSubscription(ctx, cmd, domain.WebhookSubscription{
		ID: id, ProjectID: projectID, Recipient: input.Recipient, EventTypes: input.EventTypes, URL: input.URL,
		Enabled: true, Version: 1, CreatedBy: actor.ID, CreatedAt: cmd.RequestedAt, UpdatedAt: cmd.RequestedAt,
	}, sealed)
	if err != nil {
		return CreatedWebhookSubscription{}, false, s.recordWebhookRejection(ctx, cmd, err)
	}
	if replayed {
		secret = ""
	}
	return CreatedWebhookSubscription{WebhookSubscription: created, Secret: secret}, replayed, nil
}

// SetWebhookEnabled pauses or resumes a subscription. Disabling holds queued
// deliveries; events that occur while disabled are never queued.
func (s *Service) SetWebhookEnabled(ctx context.Context, actor Actor, projectID, id string, enabled bool, idem string, expected int64, remoteAddr string) (domain.WebhookSubscription, bool, error) {
	action := "disable"
	if enabled {
		action = "enable"
	}
	repo, err := s.webhookAdmin(ctx, actor, projectID, action+".webhook_subscription", string(domain.ResourceWebhookSubscription), id, idem)
	if err != nil {
		return domain.WebhookSubscription{}, false, err
	}
	cmd := s.webhookCommand(actor, projectID, action, domain.ResourceWebhookSubscription, id, idem, remoteAddr, expected, nil)
	if err := cmd.Validate(); err != nil {
		return domain.WebhookSubscription{}, false, Invalid(err.Error())
	}
	item, replayed, err := repo.SetWebhookSubscriptionEnabled(ctx, cmd, enabled)
	return item, replayed, s.recordWebhookRejection(ctx, cmd, err)
}

func (s *Service) Webhook(ctx context.Context, actor Actor, projectID, id string) (domain.WebhookSubscription, error) {
	repo, err := s.webhookAdmin(ctx, actor, projectID, "", "", "", "")
	if err != nil {
		return domain.WebhookSubscription{}, err
	}
	return repo.WebhookSubscription(ctx, projectID, id)
}

func (s *Service) Webhooks(ctx context.Context, actor Actor, projectID string) ([]domain.WebhookSubscription, error) {
	repo, err := s.webhookAdmin(ctx, actor, projectID, "", "", "", "")
	if err != nil {
		return nil, err
	}
	return repo.WebhookSubscriptions(ctx, projectID)
}

// WebhookDeliveries returns the newest-first delivery trace of a subscription.
func (s *Service) WebhookDeliveries(ctx context.Context, actor Actor, projectID, subscriptionID string, query WebhookDeliveryQuery) (WebhookDeliveryPage, error) {
	repo, err := s.webhookAdmin(ctx, actor, projectID, "", "", "", "")
	if err != nil {
		return WebhookDeliveryPage{}, err
	}
	if query.Status != "" && !slices.Contains(webhookDeliveryStatuses, query.Status) {
		return WebhookDeliveryPage{}, Invalid("status must be one of " + strings.Join(webhookDeliveryStatuses, ", "))
	}
	if query.Limit <= 0 {
		query.Limit = 50
	}
	query.Limit = min(query.Limit, 200)
	if _, err := repo.WebhookSubscription(ctx, projectID, subscriptionID); err != nil {
		return WebhookDeliveryPage{}, err
	}
	return repo.WebhookDeliveries(ctx, projectID, subscriptionID, query)
}

// ReplayWebhookDelivery requeues a dead-lettered delivery with a fresh retry
// budget. It keeps the delivery and event identifiers, so a receiver that
// already handled the event still deduplicates it.
func (s *Service) ReplayWebhookDelivery(ctx context.Context, actor Actor, projectID, subscriptionID, deliveryID, idem, remoteAddr string) (domain.WebhookDelivery, bool, error) {
	repo, err := s.webhookAdmin(ctx, actor, projectID, "replay.webhook_delivery", string(domain.ResourceWebhookDelivery), deliveryID, idem)
	if err != nil {
		return domain.WebhookDelivery{}, false, err
	}
	cmd := s.webhookCommand(actor, projectID, "replay", domain.ResourceWebhookDelivery, deliveryID, idem, remoteAddr, 0, subscriptionID)
	if err := cmd.Validate(); err != nil {
		return domain.WebhookDelivery{}, false, Invalid(err.Error())
	}
	item, replayed, err := repo.ReplayWebhookDelivery(ctx, cmd, subscriptionID)
	return item, replayed, s.recordWebhookRejection(ctx, cmd, err)
}
