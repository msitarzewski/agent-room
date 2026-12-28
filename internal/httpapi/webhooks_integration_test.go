//go:build integration

package httpapi

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/auth"
	"github.com/msitarzewski/agent-room/internal/domain"
	"github.com/msitarzewski/agent-room/internal/postgres"
	"github.com/msitarzewski/agent-room/internal/realtime"
	"github.com/msitarzewski/agent-room/internal/webhook"
)

const (
	webhookProject = "webhook-project"
	webhookOrigin  = "http://127.0.0.1"
	webhookSession = "webhook integration session secret"
	privateTitle   = "Confidential review title"
	privateBody    = "Confidential review instructions"
)

// doorbellReceiver follows the documented receiver contract. It recomputes the
// signature itself instead of sharing code with the sender, and does work only
// after reading authoritative state over authenticated MCP.
type doorbellReceiver struct {
	t         *testing.T
	recipient string
	secret    string
	mcpURL    string
	token     string

	mu       sync.Mutex
	status   int  // Overrides the response while simulating an outage.
	deferred bool // Accepts the event now and answers over MCP later.
	pageSize int  // Requests read per MCP list call.
	pages    int  // MCP list calls made so far.
	requests []capturedWebhook
	handled  map[string]bool
	results  []string
}

type capturedWebhook struct {
	header http.Header
	body   []byte
}

func (d *doorbellReceiver) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	d.mu.Lock()
	defer d.mu.Unlock()
	d.requests = append(d.requests, capturedWebhook{r.Header.Clone(), body})
	if d.status != 0 {
		w.WriteHeader(d.status)
		return
	}
	result, status := d.receive(r.Header, body)
	d.results = append(d.results, result)
	w.WriteHeader(status)
}

func (d *doorbellReceiver) receive(header http.Header, body []byte) (string, int) {
	timestamp, deliveryID := header.Get("X-AgentRoom-Timestamp"), header.Get("X-AgentRoom-Delivery-Id")
	mac := hmac.New(sha256.New, []byte(d.secret))
	mac.Write([]byte(timestamp + "." + deliveryID + "." + string(body)))
	if !hmac.Equal([]byte("v1="+hex.EncodeToString(mac.Sum(nil))), []byte(header.Get("X-AgentRoom-Signature"))) {
		return "bad_signature", http.StatusUnauthorized
	}
	sent, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil || time.Since(time.Unix(sent, 0)).Abs() > 5*time.Minute {
		return "stale_timestamp", http.StatusUnauthorized
	}
	var envelope domain.WebhookEnvelope
	if json.Unmarshal(body, &envelope) != nil || envelope.EventID != header.Get("X-AgentRoom-Event-Id") {
		return "bad_envelope", http.StatusBadRequest
	}
	if envelope.Recipient != d.recipient || envelope.EventType != "coordination_request.created" {
		return "not_addressed", http.StatusOK
	}
	if d.handled[envelope.EventID] {
		return "duplicate", http.StatusOK
	}
	request, found, err := d.lookup(envelope)
	if err != nil {
		// Not finding the request in part of the list proves nothing, so the
		// event stays unhandled and the sender is asked to retry.
		return "lookup_incomplete", http.StatusServiceUnavailable
	}
	if !found || request.Status != "open" || request.Version != envelope.Version || request.Recipient.ID != d.recipient {
		d.handled[envelope.EventID] = true
		return "not_actionable", http.StatusOK
	}
	if d.deferred {
		d.handled[envelope.EventID] = true
		return "accepted", http.StatusOK
	}
	acknowledgement := mcpResult(d.t, mcpCall(d.t, d.mcpURL+"?project_id="+envelope.ProjectID, d.headers(), 2, "act_coordination_request",
		fmt.Sprintf(`{"request_id":%q,"action":"respond","expected_version":%d,"idempotency_key":%q,"body":"On it"}`,
			envelope.ResourceID, envelope.Version, "wake-"+envelope.EventID)))
	if !strings.Contains(string(acknowledgement), `"responded"`) {
		return "acknowledge_failed", http.StatusServiceUnavailable
	}
	d.handled[envelope.EventID] = true
	return "acknowledged", http.StatusOK
}

func (d *doorbellReceiver) headers() map[string]string {
	return map[string]string{"Authorization": "Bearer " + d.token}
}

// lookup follows every cursor until the request is found or the list ends. An
// error means the list was not read to its end.
func (d *doorbellReceiver) lookup(envelope domain.WebhookEnvelope) (domain.CoordinationRequest, bool, error) {
	cursor := ""
	for {
		arguments, _ := json.Marshal(mcpListInput{Cursor: cursor, Limit: d.pageSize})
		raw, err := decodeMCP(mcpCall(d.t, d.mcpURL+"?project_id="+envelope.ProjectID, d.headers(), 1, "list_coordination_requests", string(arguments)))
		if err != nil {
			return domain.CoordinationRequest{}, false, err
		}
		d.pages++
		var page struct {
			Items      []domain.CoordinationRequest `json:"items"`
			NextCursor string                       `json:"next_cursor"`
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			return domain.CoordinationRequest{}, false, err
		}
		for _, item := range page.Items {
			if item.ID == envelope.ResourceID {
				return item, true, nil
			}
		}
		if page.NextCursor == "" {
			return domain.CoordinationRequest{}, false, nil
		}
		if page.NextCursor == cursor {
			return domain.CoordinationRequest{}, false, errors.New("the list cursor did not advance")
		}
		cursor = page.NextCursor
	}
}

func (d *doorbellReceiver) setStatus(status int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.status = status
}

func (d *doorbellReceiver) snapshot() ([]capturedWebhook, []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return slices.Clone(d.requests), slices.Clone(d.results)
}

func (d *doorbellReceiver) expectResults(want ...string) {
	d.t.Helper()
	if _, got := d.snapshot(); !slices.Equal(got, want) {
		d.t.Fatalf("receiver results=%v want %v", got, want)
	}
}

func mcpResult(t *testing.T, response *http.Response) json.RawMessage {
	t.Helper()
	result, err := decodeMCP(response)
	if err != nil {
		t.Error(err)
	}
	return result
}

func decodeMCP(response *http.Response) (json.RawMessage, error) {
	body := readBody(response)
	for line := range strings.Lines(body) {
		if data, ok := strings.CutPrefix(strings.TrimSpace(line), "data: "); ok {
			body = data
		}
	}
	var message struct {
		Result struct {
			IsError           bool            `json:"isError"`
			StructuredContent json.RawMessage `json:"structuredContent"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(body), &message); err != nil || message.Result.IsError {
		return message.Result.StructuredContent, fmt.Errorf("MCP call status=%d err=%v body=%s", response.StatusCode, err, body)
	}
	return message.Result.StructuredContent, nil
}

type webhookHarness struct {
	t            *testing.T
	databaseURL  string
	repository   *postgres.Repository
	service      *app.Service
	auth         *auth.Manager
	gateway      *webhook.Gateway
	hub          *realtime.Hub
	public       *httptest.Server
	adapter      *httptest.Server
	receiver     *doorbellReceiver
	receiverURL  string
	requester    string
	subscription app.CreatedWebhookSubscription
	policy       app.WebhookRetryPolicy
	operator     webhookOperator
}

type webhookOperator struct {
	cookie *http.Cookie
	csrf   string
}

func newWebhookHarness(t *testing.T) *webhookHarness {
	t.Helper()
	ctx := context.Background()
	databaseURL := os.Getenv("AGENTROOM_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Fatal("AGENTROOM_TEST_DATABASE_URL is required for webhook integration tests")
	}
	repository, err := postgres.Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(repository.Close)
	lock, err := repository.Pool().Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lock.Release)
	if _, err := lock.Exec(ctx, "SELECT pg_advisory_lock($1)", httpAPITestSuiteLock); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lock.Exec(context.Background(), "SELECT pg_advisory_unlock($1)", httpAPITestSuiteLock)
	})
	if err := postgres.Migrate(ctx, repository.Pool()); err != nil {
		t.Fatal(err)
	}
	var databaseName string
	if err := repository.Pool().QueryRow(ctx, "SELECT current_database()").Scan(&databaseName); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(databaseName, "_test") {
		t.Fatalf("refusing webhook setup against non-test database %q", databaseName)
	}
	reset := `TRUNCATE webhook_deliveries,webhook_subscriptions,web_sessions,service_tokens,project_memberships,user_accounts,
		event_outbox,command_results,audit_records,events,resources,projects RESTART IDENTITY CASCADE`
	if _, err := repository.Pool().Exec(ctx, reset); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = repository.Pool().Exec(context.Background(), reset) })
	if _, err := repository.Pool().Exec(ctx, `INSERT INTO projects(id,name) VALUES($1,'Webhooks'),('other-project','Other')`, webhookProject); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Pool().Exec(ctx, `INSERT INTO user_accounts(id,username,display_name) VALUES
		('webhook-operator','webhook-operator','Webhook Operator'),('webhook-reader','webhook-reader','Reader')`); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Pool().Exec(ctx, `INSERT INTO project_memberships(project_id,user_id,capabilities) VALUES
		($1,'webhook-operator',ARRAY['webhook:manage']::text[]),
		($1,'webhook-reader',ARRAY['resource:read','resource:write','event:read']::text[])`, webhookProject); err != nil {
		t.Fatal(err)
	}

	h := &webhookHarness{
		t: t, databaseURL: databaseURL, repository: repository, hub: realtime.NewHub(),
		policy: app.WebhookRetryPolicy{MaxAttempts: 3, BaseDelay: time.Millisecond, MaxDelay: 2 * time.Millisecond, Lease: 50 * time.Millisecond},
	}
	h.receiver = &doorbellReceiver{t: t, recipient: "agent_hermes", pageSize: 200, handled: map[string]bool{}}
	receiverServer := httptest.NewServer(h.receiver)
	t.Cleanup(receiverServer.Close)
	h.receiverURL = receiverServer.URL + "/webhooks/agent-room"
	h.gateway, err = webhook.New([]byte(webhookSession), []string{receiverServer.URL})
	if err != nil {
		t.Fatal(err)
	}
	h.auth, err = auth.New(ctx, repository.Pool(), []byte(webhookSession), false, webhookOrigin, "", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	h.service = app.NewService(repository, nil)
	h.service.SetWebhooks(h.gateway)
	server := New(h.service, h.auth, h.hub, nil, nil, 1<<20, 1<<20, webhookOrigin, []string{webhookOrigin}, nil, true)
	h.public = httptest.NewServer(server.Handler())
	t.Cleanup(h.public.Close)
	h.adapter = httptest.NewServer(server.AdapterHandler())
	t.Cleanup(h.adapter.Close)

	setup := app.Actor{ID: "setup", Capabilities: map[string]struct{}{"resource:write": {}}}
	for _, project := range []string{webhookProject, "other-project"} {
		for _, id := range []string{"agent_hermes", "agent_requester", "agent_bystander"} {
			if _, err := h.service.Create(ctx, setup, domain.ResourceAgent, project, "seed-"+project+id, domain.Agent{Base: domain.Base{ID: id}, DisplayName: id, Status: "active"}, ""); err != nil {
				t.Fatal(err)
			}
		}
	}
	h.requester = h.token("agent_requester", "coordination:create", "coordination:read", "coordination:cancel", "coordination:resolve")
	h.receiver.token = h.token("agent_hermes", "coordination:read", "coordination:respond")
	h.receiver.mcpURL = h.adapter.URL + "/api/v1/mcp"
	h.operator = h.session("webhook-operator")
	return h
}

func (h *webhookHarness) token(actor string, capabilities ...string) string {
	h.t.Helper()
	expiry := time.Now().Add(time.Hour)
	created, err := auth.CreateServiceTokenWithMetadata(context.Background(), h.repository.Pool(), "token-"+actor, actor, actor,
		[]string{webhookProject, "other-project"}, capabilities, &expiry)
	if err != nil {
		h.t.Fatal(err)
	}
	return created.Token
}

func (h *webhookHarness) session(user string) webhookOperator {
	h.t.Helper()
	session, token, err := h.auth.CreateSession(context.Background(), auth.User{ID: user}, "")
	if err != nil {
		h.t.Fatal(err)
	}
	return webhookOperator{cookie: &http.Cookie{Name: auth.DevCookieName, Value: token}, csrf: session.CSRFToken}
}

func (h *webhookHarness) call(operator webhookOperator, method, path, body, idem string, version int64) *http.Response {
	h.t.Helper()
	headers := map[string]string{"Content-Type": "application/json", "Origin": webhookOrigin, "X-CSRF-Token": operator.csrf}
	if idem != "" {
		headers["Idempotency-Key"] = idem
	}
	if version > 0 {
		headers["If-Match"] = strconv.FormatInt(version, 10)
	}
	separator := "?"
	if strings.Contains(path, "?") {
		separator = "&"
	}
	return rawRequest(h.t, method, h.public.URL+"/api/v1/webhooks"+path+separator+"project_id="+webhookProject, strings.NewReader(body), headers, operator.cookie)
}

func decodeOK[T any](t *testing.T, response *http.Response, status int) T {
	t.Helper()
	body := readBody(response)
	var value T
	if response.StatusCode != status {
		t.Fatalf("status=%d want %d body=%s", response.StatusCode, status, body)
	}
	if err := json.Unmarshal([]byte(body), &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func (h *webhookHarness) subscribe() {
	h.t.Helper()
	h.subscription = decodeOK[app.CreatedWebhookSubscription](h.t, h.call(h.operator, http.MethodPost, "",
		fmt.Sprintf(`{"recipient":"agent_hermes","url":%q}`, h.receiverURL), "subscribe", 0), http.StatusCreated)
	h.receiver.secret = h.subscription.Secret
}

// ask files a directed request exactly as another agent would, over MCP.
func (h *webhookHarness) ask(project, id, recipient string) {
	h.t.Helper()
	mcpResult(h.t, mcpCall(h.t, h.adapter.URL+"/api/v1/mcp?project_id="+project, map[string]string{"Authorization": "Bearer " + h.requester}, 1, "create_coordination_request",
		fmt.Sprintf(`{"id":%q,"kind":"review","title":%q,"body":%q,"recipient":{"type":"agent","id":%q},"idempotency_key":%q}`,
			id, privateTitle, privateBody, recipient, "ask-"+project+id)))
}

func (h *webhookHarness) cancelRequest(id string) {
	h.t.Helper()
	mcpResult(h.t, mcpCall(h.t, h.adapter.URL+"/api/v1/mcp?project_id="+webhookProject, map[string]string{"Authorization": "Bearer " + h.requester}, 1, "act_coordination_request",
		fmt.Sprintf(`{"request_id":%q,"action":"cancel","expected_version":1,"idempotency_key":%q}`, id, "cancel-"+id)))
}

func (h *webhookHarness) publish() {
	h.t.Helper()
	if _, err := h.repository.DispatchOutbox(context.Background(), h.hub, 100); err != nil {
		h.t.Fatal(err)
	}
}

func (h *webhookHarness) dispatch(repository *postgres.Repository) []domain.WebhookDelivery {
	h.t.Helper()
	settled, err := repository.DispatchWebhookDeliveries(context.Background(), h.gateway, h.policy, 10)
	if err != nil {
		h.t.Fatal(err)
	}
	return settled
}

func (h *webhookHarness) deliveries() []domain.WebhookDelivery {
	h.t.Helper()
	return decodeOK[app.WebhookDeliveryPage](h.t, h.call(h.operator, http.MethodGet, "/"+h.subscription.ID+"/deliveries", "", "", 0), http.StatusOK).Items
}

func (h *webhookHarness) onlyDelivery(status string, attempts int) domain.WebhookDelivery {
	h.t.Helper()
	items := h.deliveries()
	if len(items) != 1 || items[0].Status != status || items[0].Attempts != attempts {
		h.t.Fatalf("deliveries=%+v want one %s after %d attempts", items, status, attempts)
	}
	return items[0]
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if done() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestWebhookDirectedRequestWakesReceiverExactlyOnce(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	ctx, stop := context.WithCancel(context.Background())
	var loops sync.WaitGroup
	report := func(err error) { t.Errorf("background dispatch: %v", err) }
	loops.Go(func() { h.repository.RunOutbox(ctx, h.hub, report) })
	loops.Go(func() { h.repository.RunWebhookDeliveries(ctx, h.gateway, h.policy, report) })
	defer func() { stop(); loops.Wait() }()

	h.ask(webhookProject, "review-1", "agent_hermes")
	waitFor(t, "delivery", func() bool {
		items := h.deliveries()
		return len(items) == 1 && items[0].Status == "delivered"
	})
	h.receiver.expectResults("acknowledged")
	delivery := h.onlyDelivery("delivered", 1)
	if delivery.CreatedAt.Location() != time.UTC || delivery.LastHTTPStatus != http.StatusOK || delivery.DeliveredAt == nil || delivery.LastError != "" || delivery.NextAttemptAt != nil {
		t.Fatalf("trace=%+v", delivery)
	}

	requests, _ := h.receiver.snapshot()
	wake := requests[0]
	var fields map[string]any
	if err := json.Unmarshal(wake.body, &fields); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(fields))
	for name := range fields {
		names = append(names, name)
	}
	slices.Sort(names)
	if want := []string{"event_id", "event_type", "occurred_at", "project_id", "recipient", "resource_id", "version"}; !slices.Equal(names, want) {
		t.Fatalf("envelope fields=%v", names)
	}
	if bytes.Contains(wake.body, []byte("Confidential")) || fields["resource_id"] != "review-1" || fields["version"] != float64(1) {
		t.Fatalf("envelope=%s", wake.body)
	}
	if wake.header.Get("X-AgentRoom-Delivery-Id") != delivery.ID || wake.header.Get("X-AgentRoom-Event-Id") != delivery.EventID {
		t.Fatalf("headers=%v delivery=%+v", wake.header, delivery)
	}
	if wake.header.Get(webhook.StandardIDHeader) != delivery.EventID ||
		wake.header.Get(webhook.StandardTimestampHeader) != wake.header.Get(webhook.TimestampHeader) ||
		wake.header.Get(webhook.StandardSignatureHeader) != webhook.SignStandard([]byte(h.receiver.secret), delivery.EventID, wake.header.Get(webhook.StandardTimestampHeader), wake.body) {
		t.Fatalf("standard webhook headers=%v delivery=%+v", wake.header, delivery)
	}

	var acknowledgements int
	if err := h.repository.Pool().QueryRow(ctx, `SELECT count(*) FROM events WHERE event_type='coordination_request.responded' AND actor_id='agent_hermes'`).Scan(&acknowledgements); err != nil {
		t.Fatal(err)
	}
	if acknowledgements != 1 {
		t.Fatalf("acknowledgements=%d", acknowledgements)
	}

	// Everything below replays or forges traffic at the receiver itself.
	post := func(header http.Header, body []byte) {
		t.Helper()
		request, _ := http.NewRequest(http.MethodPost, h.receiverURL, bytes.NewReader(body))
		request.Header = header
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
	}
	post(wake.header.Clone(), wake.body)
	h.receiver.expectResults("acknowledged", "duplicate")

	forged := wake.header.Clone()
	forged.Set("X-AgentRoom-Signature", webhook.Sign([]byte("whsec_wrong-key"), forged.Get("X-AgentRoom-Timestamp"), delivery.ID, wake.body))
	post(forged, wake.body)
	post(wake.header.Clone(), bytes.Replace(wake.body, []byte("review-1"), []byte("review-2"), 1))
	relabelled := wake.header.Clone()
	relabelled.Set("X-AgentRoom-Delivery-Id", "whdel_other")
	post(relabelled, wake.body)
	h.receiver.expectResults("acknowledged", "duplicate", "bad_signature", "bad_signature", "bad_signature")

	expired := wake.header.Clone()
	old := strconv.FormatInt(time.Now().Add(-6*time.Minute).Unix(), 10)
	expired.Set("X-AgentRoom-Timestamp", old)
	expired.Set("X-AgentRoom-Signature", webhook.Sign([]byte(h.receiver.secret), old, delivery.ID, wake.body))
	post(expired, wake.body)

	misaddressed := wake.header.Clone()
	body := bytes.Replace(wake.body, []byte("agent_hermes"), []byte("agent_bystander"), 1)
	misaddressed.Set("X-AgentRoom-Signature", webhook.Sign([]byte(h.receiver.secret), wake.header.Get("X-AgentRoom-Timestamp"), delivery.ID, body))
	post(misaddressed, body)
	_, results := h.receiver.snapshot()
	if !slices.Equal(results[5:], []string{"stale_timestamp", "not_addressed"}) {
		t.Fatalf("results=%v", results)
	}
	if len(h.deliveries()) != 1 {
		t.Fatal("the acknowledgement itself produced a wake")
	}
}

func TestWebhookIgnoresEverythingNotDirectedAtTheRecipient(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	ctx := context.Background()
	h.ask(webhookProject, "for-someone-else", "agent_bystander")
	h.ask("other-project", "other-project-request", "agent_hermes")

	setup := app.Actor{ID: "setup", Human: true, Capabilities: map[string]struct{}{
		"resource:write": {}, "task:transition": {}, "event:ingest": {}, "source:admin": {}, "source:hermes": {},
	}}
	if _, err := h.service.CreateCoordination(ctx, setup, webhookProject, "human-request", app.CreateCoordinationInput{
		ID: "for-a-human", Kind: "help", Title: "Judgment", Body: "Please decide", EscalationReason: "Needs a person",
		Recipient: domain.CoordinationRecipient{Type: "human", ID: "webhook-operator"},
	}, ""); err != nil {
		t.Fatal(err)
	}
	for index, item := range []struct {
		kind  domain.ResourceType
		value any
	}{
		{domain.ResourceChatMessage, domain.ChatMessage{Base: domain.Base{ID: "chat"}, AuthorID: "setup", Role: "user", Body: "agent_hermes please look at this"}},
		{domain.ResourceTask, domain.Task{Base: domain.Base{ID: "task"}, Title: "For agent_hermes", OwnerID: "agent_hermes", Status: "ready", Priority: "normal", Dependencies: []string{}}},
		{domain.ResourceEvidence, domain.Evidence{Base: domain.Base{ID: "evidence"}, Kind: "progress", Summary: "agent_hermes progress"}},
	} {
		if _, err := h.service.Create(ctx, setup, item.kind, webhookProject, "noise-"+strconv.Itoa(index), item.value, ""); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.service.TransitionTask(ctx, setup, webhookProject, "task", "working", "", "noise-transition", 1, ""); err != nil {
		t.Fatal(err)
	}
	if err := h.service.Ingest(ctx, setup, []domain.Event{{
		ProjectID: webhookProject, Type: "agent.heartbeat", SubjectType: domain.ResourceAgent, SubjectID: "agent_hermes",
		SourceSystem: "hermes", SourceEventID: "presence-1", SourceSequence: 1, Payload: json.RawMessage(`{"status":"active"}`),
	}}); err != nil {
		t.Fatal(err)
	}
	// The service rejects self-addressed requests, so write one below it.
	self := domain.CoordinationRequest{Base: domain.NewBase("self", webhookProject, time.Now()), Kind: "help", Title: "Note", Body: "To self",
		OwnerID: "agent_hermes", OwnerType: "agent", Recipient: domain.CoordinationRecipient{Type: "agent", ID: "agent_hermes"}, EvidenceIDs: []string{}, Status: "open"}
	raw, _ := json.Marshal(self)
	payload, _ := json.Marshal(map[string]any{"resource": json.RawMessage(raw)})
	command := domain.Command{ID: "self-command", ProjectID: webhookProject, Type: "create.coordination_request", SubjectType: domain.ResourceCoordinationRequest,
		SubjectID: "self", ActorID: "agent_hermes", IdempotencyKey: "self", RequestedAt: time.Now()}
	if _, err := h.repository.Execute(ctx, command, func(json.RawMessage) (app.Mutation, error) {
		return app.Mutation{Resource: raw,
			Event: domain.Event{ID: "self-event", ProjectID: webhookProject, Type: domain.WebhookCoordinationCreated, SubjectType: domain.ResourceCoordinationRequest,
				SubjectID: "self", ActorID: "agent_hermes", CommandID: command.ID, OccurredAt: time.Now(), SchemaVersion: 1, Payload: payload},
			Audit: domain.AuditRecord{Base: domain.NewBase("self-audit", webhookProject, time.Now()), ActorID: "agent_hermes", Action: command.Type, Outcome: "accepted"},
		}, nil
	}); err != nil {
		t.Fatal(err)
	}

	h.publish()
	h.dispatch(h.repository)
	var queued, unpublished int
	if err := h.repository.Pool().QueryRow(ctx, `SELECT (SELECT count(*) FROM webhook_deliveries),
		(SELECT count(*) FROM event_outbox WHERE published_at IS NULL)`).Scan(&queued, &unpublished); err != nil {
		t.Fatal(err)
	}
	if requests, _ := h.receiver.snapshot(); queued != 0 || unpublished != 0 || len(requests) != 0 {
		t.Fatalf("queued=%d unpublished=%d requests=%d", queued, unpublished, len(requests))
	}
}

func TestWebhookSkipsCancelledWorkAndReceiverRejectsLateCancellation(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.ask(webhookProject, "cancelled-early", "agent_hermes")
	h.publish()
	h.cancelRequest("cancelled-early")
	h.dispatch(h.repository)
	skipped := h.onlyDelivery("skipped", 0)
	if requests, _ := h.receiver.snapshot(); len(requests) != 0 || !strings.Contains(skipped.LastError, "cancelled") {
		t.Fatalf("requests=%d trace=%+v", len(requests), skipped)
	}
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "/"+h.subscription.ID+"/deliveries/"+skipped.ID+"/replay", "", "replay-skipped", 0), http.StatusBadRequest, "validation_failed")

	// Cancel after the claim but before the receiver looks: MCP state wins.
	h.ask(webhookProject, "cancelled-late", "agent_hermes")
	h.publish()
	sender := senderFunc(func(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
		h.cancelRequest("cancelled-late")
		return h.gateway.Deliver(ctx, attempt)
	})
	if _, err := h.repository.DispatchWebhookDeliveries(context.Background(), sender, h.policy, 10); err != nil {
		t.Fatal(err)
	}
	h.receiver.expectResults("not_actionable")
}

type senderFunc func(context.Context, app.WebhookAttempt) app.WebhookOutcome

func (f senderFunc) Deliver(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
	return f(ctx, attempt)
}

func TestWebhookRecoversFromDowntimeAndRestartWithoutDuplicateWork(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.policy.Lease = time.Minute
	h.receiver.setStatus(http.StatusServiceUnavailable)
	h.ask(webhookProject, "during-outage", "agent_hermes")
	h.publish()
	h.dispatch(h.repository)
	pending := h.onlyDelivery("pending", 1)
	if pending.LastHTTPStatus != http.StatusServiceUnavailable || pending.NextAttemptAt == nil || !pending.NextAttemptAt.After(*pending.LastAttemptAt) || pending.LastError == "" {
		t.Fatalf("outage trace=%+v", pending)
	}

	// The receiver returns and acts, but this daemon dies before it can record
	// the outcome: the delivery stays leased and its real result is unknown.
	h.receiver.setStatus(0)
	dying, err := postgres.Open(context.Background(), h.databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	crash := senderFunc(func(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
		outcome := h.gateway.Deliver(ctx, attempt)
		dying.Close()
		return outcome
	})
	if _, err := dying.DispatchWebhookDeliveries(context.Background(), crash, h.policy, 10); err == nil {
		t.Fatal("expected the interrupted outcome to be lost")
	}
	h.receiver.expectResults("acknowledged")
	h.onlyDelivery("delivering", 2)

	restarted, err := postgres.Open(context.Background(), h.databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if settled := h.dispatch(restarted); len(settled) != 0 {
		t.Fatalf("an unexpired lease was stolen: %+v", settled)
	}
	if _, err := restarted.Pool().Exec(context.Background(), `UPDATE webhook_deliveries SET next_attempt_at=now() WHERE status='delivering'`); err != nil {
		t.Fatal(err)
	}
	h.dispatch(restarted)
	// The request was answered before the crash, so nothing is sent again.
	h.onlyDelivery("skipped", 2)
	h.receiver.expectResults("acknowledged")
	// A crash before the outbox commit makes the same event dispatch again.
	if _, err := restarted.Pool().Exec(context.Background(), `UPDATE event_outbox SET published_at=NULL`); err != nil {
		t.Fatal(err)
	}
	h.publish()
	h.onlyDelivery("skipped", 2)
}

func TestWebhookRedeliveryAfterLostOutcomeIsDeduplicated(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.ask(webhookProject, "lost-outcome", "agent_hermes")
	h.publish()
	// The receiver accepts the event but has not answered over MCP yet, and its
	// response is lost. The request is still open, so it is sent a second time.
	h.receiver.deferred = true
	lost := senderFunc(func(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
		if outcome := h.gateway.Deliver(ctx, attempt); !outcome.Delivered {
			t.Errorf("first send=%+v", outcome)
		}
		return app.WebhookOutcome{Retryable: true, Error: "receiver timed out"}
	})
	if _, err := h.repository.DispatchWebhookDeliveries(context.Background(), lost, h.policy, 10); err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	h.dispatch(h.repository)
	h.onlyDelivery("delivered", 2)
	h.receiver.expectResults("accepted", "duplicate")
	requests, _ := h.receiver.snapshot()
	if !bytes.Equal(requests[0].body, requests[1].body) ||
		requests[0].header.Get("X-AgentRoom-Delivery-Id") != requests[1].header.Get("X-AgentRoom-Delivery-Id") ||
		requests[0].header.Get(webhook.StandardIDHeader) != requests[1].header.Get(webhook.StandardIDHeader) {
		t.Fatal("a retry changed the envelope or delivery identity")
	}
}

func TestWebhookBacklogForOneReceiverDoesNotDelayAnother(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	stuck := decodeOK[app.CreatedWebhookSubscription](t, h.call(h.operator, http.MethodPost, "",
		fmt.Sprintf(`{"recipient":"agent_bystander","url":%q}`, h.receiverURL), "subscribe-stuck", 0), http.StatusCreated)
	for index := range 6 {
		h.ask(webhookProject, "backlog-"+strconv.Itoa(index), "agent_bystander")
	}
	h.publish()
	h.ask(webhookProject, "healthy", "agent_hermes")
	h.publish()
	sender := senderFunc(func(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
		if attempt.Subscription == stuck.ID {
			return app.WebhookOutcome{Retryable: true, Error: "receiver timed out"}
		}
		return h.gateway.Deliver(ctx, attempt)
	})
	if _, err := h.repository.DispatchWebhookDeliveries(context.Background(), sender, h.policy, 4); err != nil {
		t.Fatal(err)
	}
	h.receiver.expectResults("acknowledged")
}

func TestWebhookShutdownRecordsAttemptInFlight(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.ask(webhookProject, "during-shutdown", "agent_hermes")
	h.publish()
	ctx, stop := context.WithCancel(context.Background())
	sender := senderFunc(func(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
		stop()
		return h.gateway.Deliver(ctx, attempt)
	})
	h.policy.Lease = time.Minute
	h.repository.RunWebhookDeliveries(ctx, sender, h.policy, func(err error) { t.Errorf("shutdown reported %v", err) })
	h.onlyDelivery("delivered", 1)
	h.receiver.expectResults("acknowledged")
}

func TestWebhookConcurrentDispatchersSendOnce(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	for index := range 12 {
		h.ask(webhookProject, "burst-"+strconv.Itoa(index), "agent_hermes")
	}
	h.publish()
	h.policy.Lease = time.Minute
	var workers sync.WaitGroup
	for range 4 {
		workers.Go(func() {
			for range 6 {
				if _, err := h.repository.DispatchWebhookDeliveries(context.Background(), h.gateway, h.policy, 3); err != nil {
					t.Error(err)
				}
			}
		})
	}
	workers.Wait()
	_, results := h.receiver.snapshot()
	if len(results) != 12 || slices.ContainsFunc(results, func(result string) bool { return result != "acknowledged" }) {
		t.Fatalf("results=%v", results)
	}
}

func TestWebhookDisableHoldsQueueAndStopsNewWakes(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.ask(webhookProject, "queued-before", "agent_hermes")
	h.publish()
	path := "/" + h.subscription.ID
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, path+"/disable", "", "disable", 0), http.StatusPreconditionRequired, "version_required")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, path+"/disable", "", "disable-stale", 7), http.StatusConflict, "version_conflict")
	disabled := decodeOK[domain.WebhookSubscription](t, h.call(h.operator, http.MethodPost, path+"/disable", "", "disable", 1), http.StatusOK)
	if disabled.Enabled || disabled.Version != 2 {
		t.Fatalf("disabled=%+v", disabled)
	}
	retried := h.call(h.operator, http.MethodPost, path+"/disable", "", "disable", 1)
	if retried.StatusCode != http.StatusOK || retried.Header.Get("Idempotency-Replayed") != "true" || retried.Header.Get("ETag") != "2" {
		t.Fatalf("retry status=%d headers=%v", retried.StatusCode, retried.Header)
	}
	_ = retried.Body.Close()
	var rejections int
	if err := h.repository.Pool().QueryRow(context.Background(), `SELECT count(*) FROM audit_records
		WHERE action='disable.webhook_subscription' AND outcome='rejected' AND actor_id='webhook-operator'`).Scan(&rejections); err != nil {
		t.Fatal(err)
	}
	if rejections != 1 {
		t.Fatalf("audited rejections=%d", rejections)
	}
	h.ask(webhookProject, "while-disabled", "agent_hermes")
	h.publish()
	h.dispatch(h.repository)
	h.onlyDelivery("pending", 0)
	if requests, _ := h.receiver.snapshot(); len(requests) != 0 {
		t.Fatalf("disabled subscription sent %d requests", len(requests))
	}

	enabled := decodeOK[domain.WebhookSubscription](t, h.call(h.operator, http.MethodPost, path+"/enable", "", "enable", 2), http.StatusOK)
	unchanged := decodeOK[domain.WebhookSubscription](t, h.call(h.operator, http.MethodPost, path+"/enable", "", "enable-again", 3), http.StatusOK)
	if !enabled.Enabled || enabled.Version != 3 || unchanged.Version != 3 {
		t.Fatalf("enabled=%+v unchanged=%+v", enabled, unchanged)
	}
	h.dispatch(h.repository)
	if delivery := h.onlyDelivery("delivered", 1); delivery.ResourceID != "queued-before" {
		t.Fatalf("delivery=%+v", delivery)
	}
}

// setEnabled toggles the harness subscription as an operator would.
func (h *webhookHarness) setEnabled(enabled bool) {
	h.t.Helper()
	action := map[bool]string{true: "enable", false: "disable"}[enabled]
	updated := decodeOK[domain.WebhookSubscription](h.t, h.call(h.operator, http.MethodPost, "/"+h.subscription.ID+"/"+action, "",
		action+"-"+strconv.FormatInt(h.subscription.Version, 10), h.subscription.Version), http.StatusOK)
	h.subscription.WebhookSubscription = updated
}

// Outbox publication can lag behind the write, so a subscription may change in
// between. Only its state when the request was written decides who is woken.
func TestWebhookEligibilityIsDecidedWhenTheRequestIsWritten(t *testing.T) {
	t.Run("disabled before publication", func(t *testing.T) {
		h := newWebhookHarness(t)
		h.subscribe()
		h.ask(webhookProject, "asked-while-enabled", "agent_hermes")
		h.setEnabled(false)
		h.publish()
		h.dispatch(h.repository)
		if held := h.onlyDelivery("pending", 0); held.ResourceID != "asked-while-enabled" {
			t.Fatalf("held=%+v", held)
		}
		if requests, _ := h.receiver.snapshot(); len(requests) != 0 {
			t.Fatalf("disabled subscription sent %d requests", len(requests))
		}
		h.setEnabled(true)
		h.dispatch(h.repository)
		h.onlyDelivery("delivered", 1)
		h.receiver.expectResults("acknowledged")
	})
	t.Run("enabled before publication", func(t *testing.T) {
		h := newWebhookHarness(t)
		h.subscribe()
		h.setEnabled(false)
		h.ask(webhookProject, "asked-while-disabled", "agent_hermes")
		h.setEnabled(true)
		h.publish()
		h.dispatch(h.repository)
		if items := h.deliveries(); len(items) != 0 {
			t.Fatalf("an excluded request was queued: %+v", items)
		}
		h.receiver.expectResults()
	})
	t.Run("subscribed before publication", func(t *testing.T) {
		h := newWebhookHarness(t)
		h.ask(webhookProject, "asked-before-subscribing", "agent_hermes")
		h.subscribe()
		h.publish()
		h.dispatch(h.repository)
		if items := h.deliveries(); len(items) != 0 {
			t.Fatalf("an earlier request was queued: %+v", items)
		}
		h.ask(webhookProject, "asked-after-subscribing", "agent_hermes")
		// Retrying the same command returns its stored result and queues nothing.
		h.ask(webhookProject, "asked-after-subscribing", "agent_hermes")
		if queued := h.onlyDelivery("pending", 0); queued.ResourceID != "asked-after-subscribing" {
			t.Fatalf("queued=%+v", queued)
		}
	})
}

func TestWebhookDeadLetterAndOperatorReplay(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.receiver.setStatus(http.StatusBadGateway)
	h.ask(webhookProject, "needs-replay", "agent_hermes")
	h.publish()
	for range h.policy.MaxAttempts + 2 {
		h.dispatch(h.repository)
		time.Sleep(4 * time.Millisecond)
	}
	dead := h.onlyDelivery("dead", h.policy.MaxAttempts)
	if requests, _ := h.receiver.snapshot(); len(requests) != h.policy.MaxAttempts || dead.LastHTTPStatus != http.StatusBadGateway || dead.NextAttemptAt != nil {
		t.Fatalf("requests=%d trace=%+v", len(requests), dead)
	}
	filtered := decodeOK[app.WebhookDeliveryPage](t, h.call(h.operator, http.MethodGet, "/"+h.subscription.ID+"/deliveries?status=dead", "", "", 0), http.StatusOK)
	if len(filtered.Items) != 1 {
		t.Fatalf("dead filter=%+v", filtered)
	}

	path := "/" + h.subscription.ID + "/deliveries/" + dead.ID + "/replay"
	disabled := decodeOK[domain.WebhookSubscription](t, h.call(h.operator, http.MethodPost, "/"+h.subscription.ID+"/disable", "", "pause", 1), http.StatusOK)
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, path, "", "replay-disabled", 0), http.StatusBadRequest, "validation_failed")
	_ = readBody(h.call(h.operator, http.MethodPost, "/"+h.subscription.ID+"/enable", "", "resume", disabled.Version))

	h.receiver.setStatus(0)
	queued := decodeOK[domain.WebhookDelivery](t, h.call(h.operator, http.MethodPost, path, "", "replay", 0), http.StatusOK)
	if queued.Status != "pending" || queued.Attempts != 0 || queued.Replays != 1 || queued.ID != dead.ID || queued.EventID != dead.EventID {
		t.Fatalf("replayed=%+v", queued)
	}
	if queued.LastError != "" || queued.LastHTTPStatus != 0 || queued.LastAttemptAt != nil {
		t.Fatalf("replay kept the earlier outcome: %+v", queued)
	}
	// Retrying the same operator command must not queue a second replay.
	if again := h.call(h.operator, http.MethodPost, path, "", "replay", 0); again.Header.Get("Idempotency-Replayed") != "true" {
		t.Fatalf("replay retry=%s", readBody(again))
	}
	h.dispatch(h.repository)
	if delivered := h.onlyDelivery("delivered", 1); delivered.Replays != 1 {
		t.Fatalf("trace=%+v", delivered)
	}
	h.receiver.expectResults("acknowledged")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, path, "", "replay-delivered", 0), http.StatusBadRequest, "validation_failed")

	var rawDetails []byte
	if err := h.repository.Pool().QueryRow(context.Background(), `SELECT details FROM audit_records
		WHERE action='replay.webhook_delivery' AND outcome='accepted' AND actor_id='webhook-operator'`).Scan(&rawDetails); err != nil {
		t.Fatal(err)
	}
	var details struct {
		Attempts    int        `json:"previous_attempts"`
		HTTPStatus  int        `json:"previous_http_status"`
		Error       string     `json:"previous_error"`
		AttemptedAt *time.Time `json:"previous_attempted_at"`
	}
	if err := json.Unmarshal(rawDetails, &details); err != nil {
		t.Fatal(err)
	}
	if details.Attempts != 3 || details.HTTPStatus != http.StatusBadGateway || !strings.Contains(details.Error, "HTTP 502") ||
		details.AttemptedAt == nil || !details.AttemptedAt.Equal(*dead.LastAttemptAt) {
		t.Fatalf("replay audit=%s", rawDetails)
	}

	// A permanent rejection is dead-lettered at once instead of being retried.
	h.receiver.setStatus(http.StatusNotFound)
	h.ask(webhookProject, "permanent", "agent_hermes")
	h.publish()
	if settled := h.dispatch(h.repository); len(settled) != 1 || settled[0].Status != "dead" || settled[0].Attempts != 1 {
		t.Fatalf("permanent failure=%+v", settled)
	}
}

func TestWebhookFinalAttemptWithUnknownOutcomeIsDeadLetteredAndReported(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.ask(webhookProject, "final-attempt", "agent_hermes")
	h.publish()
	if _, err := h.repository.Pool().Exec(context.Background(), `UPDATE webhook_deliveries SET status='delivering',attempts=$1,next_attempt_at=now()`, h.policy.MaxAttempts); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	reports := make(chan error, 1)
	go h.repository.RunWebhookDeliveries(ctx, h.gateway, h.policy, func(err error) { reports <- err })
	select {
	case err := <-reports:
		if !strings.Contains(err.Error(), "dead-lettered") || strings.Contains(err.Error(), h.receiverURL) {
			t.Fatalf("report=%v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("dead letter was not reported")
	}
	h.onlyDelivery("dead", h.policy.MaxAttempts)
	if requests, _ := h.receiver.snapshot(); len(requests) != 0 {
		t.Fatal("an exhausted delivery was sent again")
	}
}

func TestWebhookExpiredWorkerCannotOverwriteNewerAttempt(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.ask(webhookProject, "slow-worker", "agent_hermes")
	h.publish()
	slow := senderFunc(func(ctx context.Context, _ app.WebhookAttempt) app.WebhookOutcome {
		time.Sleep(h.policy.Lease + 10*time.Millisecond)
		h.dispatch(h.repository)
		return app.WebhookOutcome{Error: "late failure"}
	})
	settled, err := h.repository.DispatchWebhookDeliveries(context.Background(), slow, h.policy, 10)
	if err != nil || len(settled) != 0 {
		t.Fatalf("settled=%+v err=%v", settled, err)
	}
	h.onlyDelivery("delivered", 2)
}

// Replay restarts attempt numbers, so a worker left over from the previous
// cycle can hold the same number as the live claim.
func TestWebhookStaleWorkerCannotSettleAReplayedAttempt(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.policy.MaxAttempts, h.policy.Lease = 1, time.Minute
	h.ask(webhookProject, "replayed-under-a-slow-worker", "agent_hermes")
	h.publish()

	type worker struct {
		claimed, release, done chan struct{}
		settled                []domain.WebhookDelivery
		err                    error
	}
	start := func(outcome app.WebhookOutcome) *worker {
		w := &worker{claimed: make(chan struct{}), release: make(chan struct{}), done: make(chan struct{})}
		sender := senderFunc(func(context.Context, app.WebhookAttempt) app.WebhookOutcome {
			close(w.claimed)
			<-w.release
			return outcome
		})
		go func() {
			defer close(w.done)
			w.settled, w.err = h.repository.DispatchWebhookDeliveries(context.Background(), sender, h.policy, 10)
		}()
		return w
	}
	await := func(what string, signal <-chan struct{}) {
		t.Helper()
		select {
		case <-signal:
		case <-time.After(10 * time.Second):
			t.Fatalf("timed out waiting for %s", what)
		}
	}

	stale := start(app.WebhookOutcome{HTTPStatus: http.StatusGone, Error: "receiver returned HTTP 410"})
	await("the first claim", stale.claimed)
	if _, err := h.repository.Pool().Exec(context.Background(), `UPDATE webhook_deliveries SET next_attempt_at=now()`); err != nil {
		t.Fatal(err)
	}
	h.dispatch(h.repository)
	dead := h.onlyDelivery("dead", 1)
	decodeOK[domain.WebhookDelivery](t, h.call(h.operator, http.MethodPost, "/"+h.subscription.ID+"/deliveries/"+dead.ID+"/replay", "", "replay", 0), http.StatusOK)

	current := start(app.WebhookOutcome{Delivered: true, HTTPStatus: http.StatusNoContent})
	await("the replayed claim", current.claimed)
	close(stale.release)
	await("the stale result", stale.done)
	if stale.err != nil || len(stale.settled) != 0 {
		t.Errorf("stale worker settled=%+v err=%v", stale.settled, stale.err)
	}
	if live := h.deliveries()[0]; live.Status != "delivering" {
		t.Errorf("the stale result replaced the live claim: %+v", live)
	}
	close(current.release)
	await("the replayed result", current.done)
	if current.err != nil || len(current.settled) != 1 {
		t.Errorf("replayed worker settled=%+v err=%v", current.settled, current.err)
	}
	if final := h.onlyDelivery("delivered", 1); final.Replays != 1 || final.LastHTTPStatus != http.StatusNoContent || final.LastError != "" {
		t.Fatalf("final=%+v", final)
	}
}

// An expired lease means the latest outcome is unknown, so the trace must not
// keep presenting the one before it.
func TestWebhookLeaseRecoveryClearsTheEarlierOutcome(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.policy.MaxAttempts, h.policy.Lease = 4, time.Minute
	h.receiver.setStatus(http.StatusBadGateway)
	h.ask(webhookProject, "interrupted", "agent_hermes")
	h.publish()
	h.dispatch(h.repository)
	if failed := h.onlyDelivery("pending", 1); failed.LastHTTPStatus != http.StatusBadGateway {
		t.Fatalf("first failure=%+v", failed)
	}
	interrupt := func() {
		t.Helper()
		if _, err := h.repository.Pool().Exec(context.Background(), `UPDATE webhook_deliveries
			SET status='delivering',attempts=attempts+1,last_attempt_at=now(),next_attempt_at=now()`); err != nil {
			t.Fatal(err)
		}
	}

	interrupt()
	var reclaimed []domain.WebhookDelivery
	sender := senderFunc(func(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
		reclaimed = h.deliveries()
		return h.gateway.Deliver(ctx, attempt)
	})
	if _, err := h.repository.DispatchWebhookDeliveries(context.Background(), sender, h.policy, 10); err != nil {
		t.Fatal(err)
	}
	if len(reclaimed) != 1 || reclaimed[0].Attempts != 3 || reclaimed[0].LastHTTPStatus != 0 || reclaimed[0].LastError != "" || reclaimed[0].LastAttemptAt == nil {
		t.Fatalf("reclaimed=%+v", reclaimed)
	}
	if failed := h.onlyDelivery("pending", 3); failed.LastHTTPStatus != http.StatusBadGateway {
		t.Fatalf("third failure=%+v", failed)
	}

	interrupt()
	h.dispatch(h.repository)
	if dead := h.onlyDelivery("dead", 4); dead.LastHTTPStatus != 0 || !strings.Contains(dead.LastError, "unknown") || dead.LastAttemptAt == nil {
		t.Fatalf("dead=%+v", dead)
	}
}

// Requests are listed newest first, so the one that rang the doorbell can be
// on a later page by the time the receiver looks.
func TestWebhookReceiverFollowsEveryPageBeforeDeciding(t *testing.T) {
	h := newWebhookHarness(t)
	h.subscribe()
	h.receiver.pageSize = 2
	h.ask(webhookProject, "older", "agent_hermes")
	for index := range 3 {
		h.ask(webhookProject, "newer-"+strconv.Itoa(index), "agent_hermes")
	}
	h.publish()
	oldest := func() string {
		t.Helper()
		if _, err := h.repository.DispatchWebhookDeliveries(context.Background(), h.gateway, h.policy, 1); err != nil {
			t.Fatal(err)
		}
		var status string
		if err := h.repository.Pool().QueryRow(context.Background(), `SELECT document->>'status' FROM resources
			WHERE project_id=$1 AND kind=$2 AND id='older'`, webhookProject, domain.ResourceCoordinationRequest).Scan(&status); err != nil {
			t.Fatal(err)
		}
		return status
	}

	// The second page is unavailable: a miss on the first proves nothing, so
	// the receiver must ask for a retry instead of discarding the event.
	target, err := url.Parse(h.adapter.URL)
	if err != nil {
		t.Fatal(err)
	}
	forward := httputil.NewSingleHostReverseProxy(target)
	var outage atomic.Bool
	flaky := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if outage.Load() && bytes.Contains(body, []byte(`"cursor":"`)) {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		forward.ServeHTTP(w, r)
	}))
	defer flaky.Close()
	h.receiver.mcpURL = flaky.URL + "/api/v1/mcp"
	outage.Store(true)
	if status := oldest(); status != "open" {
		t.Fatalf("request status=%s during the outage", status)
	}
	h.receiver.expectResults("lookup_incomplete")

	outage.Store(false)
	h.receiver.pages = 0
	time.Sleep(5 * time.Millisecond)
	if _, err := h.repository.Pool().Exec(context.Background(), `UPDATE webhook_deliveries SET next_attempt_at=now()+interval '1 hour' WHERE resource_id<>'older'`); err != nil {
		t.Fatal(err)
	}
	if status := oldest(); status != "responded" {
		t.Fatalf("request status=%s after the outage", status)
	}
	h.receiver.expectResults("lookup_incomplete", "acknowledged")
	if h.receiver.pages != 2 {
		t.Fatalf("the request was found after %d pages, want 2", h.receiver.pages)
	}
}

func TestWebhookEquivalentDestinationsShareOneSubscription(t *testing.T) {
	h := newWebhookHarness(t)
	gateway, err := webhook.New([]byte(webhookSession), []string{"http://localhost", "https://hooks.example.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	h.service.SetWebhooks(gateway)
	keys := 0
	create := func(destination string) *http.Response {
		keys++
		return h.call(h.operator, http.MethodPost, "", fmt.Sprintf(`{"recipient":"agent_hermes","url":%q}`, destination), "equivalent-"+strconv.Itoa(keys), 0)
	}
	for _, item := range []struct {
		submitted, stored string
		equivalents       []string
	}{
		{"https://Hooks.Example.INVALID:443/Agent/Room", "https://hooks.example.invalid/Agent/Room", []string{
			"https://hooks.example.invalid/Agent/Room", "https://HOOKS.example.invalid/Agent/Room",
			"https://hooks.example.invalid:443/Agent/Room", "HTTPS://hooks.example.invalid/Agent/Room",
		}},
		{"http://localhost/Agent/Room", "http://localhost/Agent/Room", []string{"http://LocalHost/Agent/Room", "http://localhost:80/Agent/Room"}},
		// Paths stay case-sensitive, so these are different receivers.
		{"https://hooks.example.invalid/agent/room", "https://hooks.example.invalid/agent/room", nil},
		{"https://hooks.example.invalid/Agent/Room/", "https://hooks.example.invalid/Agent/Room/", nil},
	} {
		if created := decodeOK[app.CreatedWebhookSubscription](t, create(item.submitted), http.StatusCreated); created.URL != item.stored {
			t.Errorf("%s stored as %s, want %s", item.submitted, created.URL, item.stored)
		}
		for _, equivalent := range item.equivalents {
			response := create(equivalent)
			if body := readBody(response); response.StatusCode != http.StatusBadRequest || !strings.Contains(body, "already exists") {
				t.Errorf("%s was accepted beside %s: status=%d body=%s", equivalent, item.stored, response.StatusCode, body)
			}
		}
	}
}

func TestWebhookConcurrentIdenticalCreatesProduceOneSubscription(t *testing.T) {
	h := newWebhookHarness(t)
	body := fmt.Sprintf(`{"recipient":"agent_hermes","url":%q}`, h.receiverURL)
	var workers sync.WaitGroup
	statuses := make([]int, 8)
	secrets := make([]bool, len(statuses))
	for index := range statuses {
		workers.Go(func() {
			response := h.call(h.operator, http.MethodPost, "", body, "same-key", 0)
			statuses[index] = response.StatusCode
			secrets[index] = strings.Contains(readBody(response), `"secret":"whsec_`)
		})
	}
	workers.Wait()
	shown := 0
	for index, status := range statuses {
		if status != http.StatusCreated && status != http.StatusConflict {
			t.Errorf("status=%d", status)
		}
		if secrets[index] {
			shown++
		}
	}
	list := decodeOK[struct {
		Items []domain.WebhookSubscription `json:"items"`
	}](t, h.call(h.operator, http.MethodGet, "", "", "", 0), http.StatusOK)
	if len(list.Items) != 1 || shown != 1 {
		t.Fatalf("subscriptions=%d secrets shown=%d statuses=%v", len(list.Items), shown, statuses)
	}
}

func TestWebhookAdministrationBoundaries(t *testing.T) {
	h := newWebhookHarness(t)
	ctx := context.Background()
	create := func(body string) string { return fmt.Sprintf(body, h.receiverURL) }
	valid := create(`{"recipient":"agent_hermes","url":%q}`)

	reader := h.session("webhook-reader")
	for _, request := range []struct{ method, path, idem string }{
		{http.MethodGet, "", ""}, {http.MethodGet, "/any", ""}, {http.MethodGet, "/any/deliveries", ""}, {http.MethodPost, "", "denied-create"},
		{http.MethodPost, "/any/enable", "denied-enable"}, {http.MethodPost, "/any/deliveries/any/replay", "denied-replay"},
	} {
		body := ""
		if request.path == "" && request.method == http.MethodPost {
			body = valid
		}
		expectHTTPProblem(t, h.call(reader, request.method, request.path, body, request.idem, 1), http.StatusForbidden, "capability_denied")
	}
	bearer := map[string]string{"Authorization": "Bearer " + h.requester}
	expectHTTPProblem(t, rawRequest(t, http.MethodGet, h.public.URL+"/api/v1/webhooks?project_id="+webhookProject, nil, bearer, nil), http.StatusForbidden, "service_token_scope")
	if response := rawRequest(t, http.MethodGet, h.adapter.URL+"/api/v1/webhooks?project_id="+webhookProject, nil, bearer, nil); response.StatusCode != http.StatusNotFound {
		t.Fatalf("adapter listener exposed webhooks: %d", response.StatusCode)
	}
	agent := app.Actor{ID: "agent_hermes", Capabilities: map[string]struct{}{"webhook:manage": {}}}
	if _, err := h.service.Webhooks(ctx, agent, webhookProject); err != app.ErrDenied {
		t.Fatalf("agent administration err=%v", err)
	}
	expectHTTPProblem(t, h.call(webhookOperator{cookie: h.operator.cookie}, http.MethodPost, "", valid, "no-csrf", 0), http.StatusForbidden, "csrf_failed")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "", valid, "", 0), http.StatusBadRequest, "idempotency_key_required")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "/any/deliveries/any/replay", "", "", 0), http.StatusBadRequest, "idempotency_key_required")
	for _, suffix := range []string{"", "/any", "/any/deliveries"} {
		expectHTTPProblem(t, rawRequest(t, http.MethodGet, h.public.URL+"/api/v1/webhooks"+suffix, nil, nil, h.operator.cookie), http.StatusBadRequest, "project_required")
	}
	for _, suffix := range []string{"", "/any/deliveries/any/replay"} {
		expectHTTPProblem(t, rawRequest(t, http.MethodPost, h.public.URL+"/api/v1/webhooks"+suffix, nil,
			map[string]string{"Origin": webhookOrigin, "X-CSRF-Token": h.operator.csrf}, h.operator.cookie), http.StatusBadRequest, "project_required")
	}

	for name, body := range map[string]string{
		"unapproved":  `{"recipient":"agent_hermes","url":"http://127.0.0.1:1/hook"}`,
		"remote-http": `{"recipient":"agent_hermes","url":"http://hooks.example.invalid/hook"}`,
		"unknown":     create(`{"recipient":"agent_nobody","url":%q}`),
		"empty":       create(`{"recipient":"","url":%q}`),
		"event-type":  create(`{"recipient":"agent_hermes","url":%q,"event_types":["chat_message.created"]}`),
		"no-events":   create(`{"recipient":"agent_hermes","url":%q,"event_types":[]}`),
		"duplicate":   create(`{"recipient":"agent_hermes","url":%q,"event_types":["coordination_request.created","coordination_request.created"]}`),
		"secret":      create(`{"recipient":"agent_hermes","url":%q,"secret":"chosen"}`),
	} {
		expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "", body, "invalid-"+name, 0), http.StatusBadRequest, "validation_failed")
	}

	first := h.call(h.operator, http.MethodPost, "", valid, "subscribe", 0)
	if first.Header.Get("ETag") != "1" {
		t.Fatalf("headers=%v", first.Header)
	}
	h.subscription = decodeOK[app.CreatedWebhookSubscription](t, first, http.StatusCreated)
	if !strings.HasPrefix(h.subscription.Secret, "whsec_") || !h.subscription.Enabled || !slices.Equal(h.subscription.EventTypes, []string{"coordination_request.created"}) || h.subscription.CreatedBy != "webhook-operator" {
		t.Fatalf("subscription=%+v", h.subscription.WebhookSubscription)
	}
	replay := h.call(h.operator, http.MethodPost, "", valid, "subscribe", 0)
	if replay.Header.Get("Idempotency-Replayed") != "true" {
		t.Fatal("create was not replayed")
	}
	if repeated := decodeOK[app.CreatedWebhookSubscription](t, replay, http.StatusCreated); repeated.ID != h.subscription.ID || repeated.Secret != "" {
		t.Fatal("create replay returned a different subscription or exposed the secret")
	}
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "", create(`{"recipient":"agent_bystander","url":%q}`), "subscribe", 0), http.StatusConflict, "idempotency_conflict")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "", valid, "subscribe-twice", 0), http.StatusBadRequest, "validation_failed")

	path := "/" + h.subscription.ID
	var stored string
	if err := h.repository.Pool().QueryRow(ctx, `SELECT concat_ws(' ',
		(SELECT string_agg(encode(secret_ciphertext,'escape')||' '||url,' ') FROM webhook_subscriptions),
		(SELECT string_agg(resource::text,' ') FROM command_results),
		(SELECT string_agg(document::text,' ') FROM resources),
		(SELECT string_agg(details::text,' ') FROM audit_records))`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"list": readBody(h.call(h.operator, http.MethodGet, "", "", "", 0)),
		"get":  readBody(h.call(h.operator, http.MethodGet, path, "", "", 0)),
	} {
		if !strings.Contains(content, h.subscription.ID) || strings.Contains(content, "secret") || strings.Contains(content, "whsec_") {
			t.Fatalf("%s=%s", name, content)
		}
	}
	if strings.Contains(stored, h.subscription.Secret) {
		t.Fatal("signing secret was stored in plaintext")
	}
	expectHTTPProblem(t, h.call(h.operator, http.MethodGet, "/missing", "", "", 0), http.StatusNotFound, "not_found")
	expectHTTPProblem(t, h.call(h.operator, http.MethodGet, "/missing/deliveries", "", "", 0), http.StatusNotFound, "not_found")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "/missing/enable", "", "missing-enable", 1), http.StatusNotFound, "not_found")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, "/missing/deliveries/x/replay", "", "missing-subscription", 0), http.StatusNotFound, "not_found")
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, path+"/deliveries/missing/replay", "", "missing-delivery", 0), http.StatusNotFound, "not_found")
	expectHTTPProblem(t, h.call(h.operator, http.MethodGet, path+"/deliveries?status=lost", "", "", 0), http.StatusBadRequest, "validation_failed")
	expectHTTPProblem(t, h.call(h.operator, http.MethodGet, path+"/deliveries?cursor=bad", "", "", 0), http.StatusBadRequest, "validation_failed")

	for index := range 3 {
		h.ask(webhookProject, "page-"+strconv.Itoa(index), "agent_hermes")
	}
	h.publish()
	seen := map[string]bool{}
	cursor := ""
	for range 2 {
		page := decodeOK[app.WebhookDeliveryPage](t, h.call(h.operator, http.MethodGet, path+"/deliveries?limit=2&cursor="+cursor, "", "", 0), http.StatusOK)
		for _, item := range page.Items {
			seen[item.ResourceID] = true
		}
		cursor = page.NextCursor
	}
	if len(seen) != 3 || cursor != "" {
		t.Fatalf("paged=%v cursor=%q", seen, cursor)
	}

	// Disabling frees the recipient and URL for a rotated secret; re-enabling
	// the old subscription alongside it is refused.
	_ = readBody(h.call(h.operator, http.MethodPost, path+"/disable", "", "rotate-disable", 1))
	rotated := decodeOK[app.CreatedWebhookSubscription](t, h.call(h.operator, http.MethodPost, "", valid, "rotate-create", 0), http.StatusCreated)
	if rotated.ID == h.subscription.ID || rotated.Secret == h.subscription.Secret {
		t.Fatal("rotation reused identity or secret")
	}
	expectHTTPProblem(t, h.call(h.operator, http.MethodPost, path+"/enable", "", "rotate-enable", 2), http.StatusBadRequest, "validation_failed")

	unconfigured := app.NewService(h.repository, nil)
	human := app.Actor{ID: "webhook-operator", Human: true, Capabilities: map[string]struct{}{"webhook:manage": {}}}
	if _, err := unconfigured.Webhooks(ctx, human, webhookProject); err != app.ErrUnsupported {
		t.Fatalf("unconfigured err=%v", err)
	}
	if _, err := h.service.Webhooks(ctx, human, " "); err == nil {
		t.Fatal("blank project accepted")
	}
}
