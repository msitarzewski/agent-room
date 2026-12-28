package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/msitarzewski/agent-room/internal/adapters"
	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/auth"
	"github.com/msitarzewski/agent-room/internal/domain"
	"github.com/msitarzewski/agent-room/internal/webhook"
)

func TestReportDispatchDoesNotLoadDaemonConfigOrDatabase(t *testing.T) {
	previous := os.Args
	defer func() { os.Args = previous }()
	t.Setenv("AGENTROOM_DATABASE_URL", "invalid-database-never-contacted")
	os.Args = []string{"agentroomctl", "report", "--unexpected", "private-value"}
	err := run()
	if err == nil || !strings.Contains(err.Error(), "invalid report arguments") || strings.Contains(err.Error(), "private-value") {
		t.Fatalf("dispatch error=%v", err)
	}
	os.Args = []string{"agentroomctl", "report", "unapproved-body"}
	if err := run(); err == nil || !strings.Contains(err.Error(), "named metadata flags only") {
		t.Fatalf("positional input error=%v", err)
	}
}

func TestReportRetryDoesNotRequireNativeSessionOrCreateObservations(t *testing.T) {
	root := t.TempDir()
	token := filepath.Join(root, "token")
	if err := os.WriteFile(token, []byte("fixture-only-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_THREAD_ID", "")
	if err := report([]string{"--retry", "--project-id", "project", "--runtime", "codex", "--agent-id", "actor", "--instance-id", "instance", "--state-dir", filepath.Join(root, "state"), "--token-file", token, "--adapter-url", "http://127.0.0.1:9091"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "report.json")); !os.IsNotExist(err) {
		t.Fatal("retry-only fabricated an observation")
	}
}

func TestSummarizeServiceTokenExpiry(t *testing.T) {
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	past := now.Add(-time.Hour)
	soon := now.Add(5 * 24 * time.Hour)
	later := now.Add(40 * 24 * time.Hour)
	revoked := now.Add(-24 * time.Hour)

	summary := auth.SummarizeServiceTokenExpiry([]auth.ServiceTokenMetadata{
		{ID: "expired", Name: "Expired", ActorID: "a1", ExpiresAt: &past},
		{ID: "expiring", Name: "Expiring", ActorID: "a2", ExpiresAt: &soon},
		{ID: "healthy", Name: "Healthy", ActorID: "a3", ExpiresAt: &later},
		{ID: "revoked", Name: "Revoked", ActorID: "a4", ExpiresAt: &past, RevokedAt: &revoked},
	}, now, 14*24*time.Hour)

	if summary.Active != 2 || summary.Revoked != 1 || len(summary.Expired) != 1 || len(summary.Expiring) != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	if summary.Expired[0].ID != "expired" || summary.Expiring[0].ID != "expiring" {
		t.Fatalf("unexpected token classification: %+v", summary)
	}
}

func TestReportBatchStdin(t *testing.T) {
	root := t.TempDir()
	token := filepath.Join(root, "token")
	if err := os.WriteFile(token, []byte("fixture-only-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("project_id") != "project" {
			t.Error("project flag was not used as the batch default")
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()
	input, err := os.CreateTemp(root, "stdin")
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	output, err := os.CreateTemp(root, "stdout")
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	if _, err := input.WriteString(`{"runtime":"codex","agent_id":"agent","instance_id":"instance","display_name":"Agent","session_id":"native","cockpit_state":"working"}` + "\n" + `{"runtime":"claude","agent_id":"other","instance_id":"other","display_name":"Other","session_id":"other","cockpit_state":"done"}` + "\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := input.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	previousIn, previousOut, previousArgs := os.Stdin, os.Stdout, os.Args
	defer func() { os.Stdin, os.Stdout, os.Args = previousIn, previousOut, previousArgs }()
	os.Stdin, os.Stdout = input, output
	os.Args = []string{"agentroomctl", "report", "--batch-stdin", "--project-id", "project", "--state-dir", filepath.Join(root, "state"), "--token-file", token, "--adapter-url", server.URL, "--timeout", "2s"}
	t.Setenv("AGENTROOM_DATABASE_URL", "invalid-database-never-contacted")
	if err := run(); err != nil {
		t.Fatal(err)
	}
	if _, err := output.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	var results []adapters.BatchReportResult
	if err := json.NewDecoder(output).Decode(&results); err != nil {
		t.Fatal(err)
	}
	if len(results) != 2 || results[0].Delivered != 1 || results[1].Delivered != 1 {
		t.Fatalf("batch output: %+v", results)
	}
	if err := input.Truncate(0); err != nil {
		t.Fatal(err)
	}
	if _, err := input.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := input.WriteString("not-json"); err != nil {
		t.Fatal(err)
	}
	if _, err := input.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	if err := run(); err == nil || !strings.Contains(err.Error(), "invalid cockpit JSON") {
		t.Fatalf("invalid batch error = %v", err)
	}
}

// recordingWebhooks captures what the CLI asks of storage. Behaviour against
// PostgreSQL is covered by the webhook integration tests.
type recordingWebhooks struct {
	app.Repository
	commands []domain.Command
	enabled  []bool
	query    app.WebhookDeliveryQuery
}

func (r *recordingWebhooks) CoordinationRecipientExists(context.Context, string, domain.CoordinationRecipient) (bool, error) {
	return true, nil
}

func (r *recordingWebhooks) CreateWebhookSubscription(_ context.Context, command domain.Command, item domain.WebhookSubscription, _ []byte) (domain.WebhookSubscription, bool, error) {
	r.commands = append(r.commands, command)
	return item, false, nil
}

func (r *recordingWebhooks) SetWebhookSubscriptionEnabled(_ context.Context, command domain.Command, enabled bool) (domain.WebhookSubscription, bool, error) {
	r.commands, r.enabled = append(r.commands, command), append(r.enabled, enabled)
	return domain.WebhookSubscription{ID: command.SubjectID, Enabled: enabled}, false, nil
}

func (r *recordingWebhooks) WebhookSubscription(_ context.Context, projectID, id string) (domain.WebhookSubscription, error) {
	if id == "missing" {
		return domain.WebhookSubscription{}, app.ErrNotFound
	}
	return domain.WebhookSubscription{ID: id, ProjectID: projectID, Version: 7}, nil
}

func (r *recordingWebhooks) WebhookSubscriptions(context.Context, string) ([]domain.WebhookSubscription, error) {
	return []domain.WebhookSubscription{{ID: "whsub_a"}}, nil
}

func (r *recordingWebhooks) WebhookDeliveries(_ context.Context, _, _ string, query app.WebhookDeliveryQuery) (app.WebhookDeliveryPage, error) {
	r.query = query
	return app.WebhookDeliveryPage{Items: []domain.WebhookDelivery{{ID: "whdel_a", Status: "dead"}}}, nil
}

func (r *recordingWebhooks) ReplayWebhookDelivery(_ context.Context, command domain.Command, _ string) (domain.WebhookDelivery, bool, error) {
	r.commands = append(r.commands, command)
	return domain.WebhookDelivery{ID: command.SubjectID, Status: "pending"}, false, nil
}

func TestWebhookCommands(t *testing.T) {
	gateway, err := webhook.New([]byte("agentroomctl webhook test session secret"), []string{"http://127.0.0.1:8644"})
	if err != nil {
		t.Fatal(err)
	}
	repository := &recordingWebhooks{}
	service := app.NewService(repository, nil)
	service.SetWebhooks(gateway)
	run := func(args ...string) (string, error) {
		var out bytes.Buffer
		err := webhookCommand(context.Background(), service, args, &out)
		return out.String(), err
	}

	for name, check := range map[string]struct {
		args   []string
		output string
		secret bool
	}{
		"create":            {[]string{"create", "project", "agent_hermes", "http://127.0.0.1:8644/hook"}, `"recipient":"agent_hermes"`, true},
		"create with event": {[]string{"create", "project", "agent_hermes", "http://127.0.0.1:8644/hook", "coordination_request.created"}, `"enabled":true`, true},
		"list":              {[]string{"list", "project"}, `"items":[{"id":"whsub_a"`, false},
		"replay":            {[]string{"replay", "project", "whsub_a", "whdel_a"}, `"id":"whdel_a"`, false},
	} {
		output, err := run(check.args...)
		if err != nil || !strings.Contains(output, check.output) || strings.Contains(output, `"secret":"whsec_`) != check.secret {
			t.Errorf("%s: output=%s err=%v", name, output, err)
		}
	}

	repository.commands = nil
	for _, action := range []string{"enable", "disable"} {
		if _, err := run(action, "project", "whsub_a"); err != nil {
			t.Fatal(err)
		}
	}
	first, second := repository.commands[0], repository.commands[1]
	if first.ExpectedVersion != 7 || first.ActorID != "local-operator" || first.IdempotencyKey == second.IdempotencyKey || !repository.enabled[0] || repository.enabled[1] {
		t.Fatalf("commands=%+v enabled=%v", repository.commands, repository.enabled)
	}
	if _, err := run("deliveries", "project", "whsub_a", "dead", "next-page"); err != nil || repository.query.Status != "dead" || repository.query.Cursor != "next-page" {
		t.Fatalf("query=%+v err=%v", repository.query, err)
	}
	if _, err := run("disable", "project", "missing"); err != app.ErrNotFound {
		t.Fatalf("missing err=%v", err)
	}
	if _, err := run("create", "project", "agent_hermes", "http://127.0.0.1:9999/hook"); err == nil || !strings.Contains(err.Error(), "AGENTROOM_WEBHOOK_ALLOWED_ORIGINS") {
		t.Fatalf("unapproved err=%v", err)
	}
	for _, args := range [][]string{nil, {"list"}, {"list", "project", "extra"}, {"create", "project", "agent"}, {"enable", "project"}, {"deliveries", "project"}, {"replay", "project", "whsub_a"}, {"delete", "project", "whsub_a"}} {
		if err := webhookCommand(context.Background(), service, args, io.Discard); err == nil || !strings.HasPrefix(err.Error(), "usage:") {
			t.Errorf("%v err=%v", args, err)
		}
	}
}
