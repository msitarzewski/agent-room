package webhook

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/domain"
)

const testSessionSecret = "webhook unit test session secret"

func newTestGateway(t *testing.T, origins ...string) *Gateway {
	t.Helper()
	gateway, err := New([]byte(testSessionSecret), origins)
	if err != nil {
		t.Fatal(err)
	}
	return gateway
}

func attemptFor(t *testing.T, gateway *Gateway, url string) app.WebhookAttempt {
	t.Helper()
	_, sealed, err := gateway.NewSecret("whsub_test")
	if err != nil {
		t.Fatal(err)
	}
	return app.WebhookAttempt{
		DeliveryID: "whdel_test", Subscription: "whsub_test", Attempt: 1, URL: url, SealedSecret: sealed,
		Envelope: domain.WebhookEnvelope{EventID: "event-1", EventType: domain.WebhookCoordinationCreated, ProjectID: "project",
			Recipient: "agent_hermes", ResourceID: "request-1", Version: 1, OccurredAt: time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)},
	}
}

// The vector is published in the receiver contract so any runtime can check
// its verifier against it.
func TestSignMatchesPublishedVector(t *testing.T) {
	body := []byte(`{"event_id":"event-1","event_type":"coordination_request.created","project_id":"example-project","recipient":"agent_hermes","resource_id":"request-1","version":1,"occurred_at":"2026-12-27T12:00:00Z"}`)
	got := Sign([]byte("arwh_example-signing-key"), "1798372800", "whdel_example", body)
	if want := "v1=25bd255558e051f36961b772fd5489086423b1a85ad505417d6a2ad21cfce2f7"; got != want {
		t.Fatalf("signature=%s want %s", got, want)
	}
}

func TestDestinationPolicy(t *testing.T) {
	gateway := newTestGateway(t, "http://127.0.0.1:8644", "http://[::1]:8644/", "http://localhost:8644", "https://Hooks.Example.Invalid")
	for _, allowed := range []string{
		"http://127.0.0.1:8644/webhooks/agent-room", "http://[::1]:8644/x", "http://LOCALHOST:8644", "https://hooks.example.invalid/a", "https://hooks.example.invalid:443/a",
	} {
		if err := gateway.ValidateDestination(allowed); err != nil {
			t.Errorf("%s: %v", allowed, err)
		}
	}
	for _, denied := range []string{
		"", "/relative", "http://", "http:127.0.0.1", "ftp://127.0.0.1:8644/", "file:///etc/passwd",
		"http://127.0.0.1:8645/", "https://127.0.0.1:8644/", "http://127.0.0.1/", "http://127.0.0.2:8644/",
		"http://hooks.example.invalid/a", "https://hooks.example.invalid:8443/a", "https://hooks.example.invalid.attacker.invalid/",
		"http://169.254.169.254/latest", "http://2130706433:8644/", "http://0.0.0.0:8644/", "http://127.0.0.1.example.invalid:8644/",
		"http://user:pass@127.0.0.1:8644/", "http://127.0.0.1:8644/?a=b", "http://127.0.0.1:8644/?", "http://127.0.0.1:8644/#f",
		"http://127.0.0.1:0/", "http://127.0.0.1:99999/", "http://127.0.0.1:/", "http://127.0.0.1:8644/\r\nX: y", "http://127.0.0.1:8644/ a",
		"http://127.0.0.1:8644/" + strings.Repeat("a", 2048),
	} {
		var validation app.ValidationError
		if err := gateway.ValidateDestination(denied); !errors.As(err, &validation) {
			t.Errorf("%q was not rejected as invalid: %v", denied, err)
		}
	}
	if err := newTestGateway(t).ValidateDestination("http://127.0.0.1:8644/"); err == nil {
		t.Fatal("an empty allowlist must deny every destination")
	}
	for _, origin := range []string{"http://127.0.0.1:8644/path", "http://hooks.example.invalid", "*", ""} {
		if _, err := New([]byte(testSessionSecret), []string{origin}); err == nil {
			t.Errorf("origin %q accepted", origin)
		}
	}
	if _, err := New([]byte("short"), nil); err == nil {
		t.Fatal("short session secret accepted")
	}
}

func TestSealedSecretIsBoundToItsSubscriptionAndSession(t *testing.T) {
	gateway := newTestGateway(t)
	secret, sealed, err := gateway.NewSecret("whsub_a")
	if err != nil {
		t.Fatal(err)
	}
	if opened, err := gateway.openSecret("whsub_a", sealed); err != nil || string(opened) != secret {
		t.Fatalf("round trip err=%v", err)
	}
	if strings.Contains(string(sealed), secret) {
		t.Fatal("secret was not encrypted")
	}
	if _, err := gateway.openSecret("whsub_b", sealed); err == nil {
		t.Fatal("ciphertext moved between subscriptions")
	}
	if _, err := gateway.openSecret("whsub_a", sealed[:4]); err == nil {
		t.Fatal("truncated ciphertext accepted")
	}
	rotated, err := New([]byte("a different session secret, 32 b+"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rotated.openSecret("whsub_a", sealed); err == nil {
		t.Fatal("ciphertext survived session secret rotation")
	}
}

func TestDeliverClassifiesReceiverResponses(t *testing.T) {
	status := http.StatusOK
	var elsewhere int
	mux := http.NewServeMux()
	mux.HandleFunc("/hook", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "AgentRoom-Webhook/dev" || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("headers=%v", r.Header)
		}
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(status)
		_, _ = w.Write([]byte("receiver detail that must not be recorded"))
	})
	mux.HandleFunc("/elsewhere", func(http.ResponseWriter, *http.Request) { elsewhere++ })
	server := httptest.NewServer(mux)
	defer server.Close()
	gateway := newTestGateway(t, server.URL)
	attempt := attemptFor(t, gateway, server.URL+"/hook")
	for code, want := range map[int]app.WebhookOutcome{
		200: {Delivered: true}, 204: {Delivered: true},
		302: {}, 307: {}, 308: {}, 400: {}, 401: {}, 404: {}, 410: {},
		408: {Retryable: true}, 425: {Retryable: true}, 429: {Retryable: true}, 500: {Retryable: true}, 503: {Retryable: true},
	} {
		status = code
		got := gateway.Deliver(context.Background(), attempt)
		if got.Delivered != want.Delivered || got.Retryable != want.Retryable || got.HTTPStatus != code || (got.Error == "") != want.Delivered || strings.Contains(got.Error, "detail") {
			t.Errorf("status %d: %+v", code, got)
		}
	}
	if elsewhere != 0 {
		t.Fatal("a redirect was followed")
	}

	if got := newTestGateway(t).Deliver(context.Background(), attempt); got.Retryable || !strings.Contains(got.Error, "not approved") {
		t.Fatalf("withdrawn origin: %+v", got)
	}
	attempt.SealedSecret = []byte("corrupt")
	if got := gateway.Deliver(context.Background(), attempt); got.Retryable || !strings.Contains(got.Error, "recreate the subscription") {
		t.Fatalf("unusable secret: %+v", got)
	}
}

func TestDeliverClassifiesTransportFailures(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed := "http://" + listener.Addr().String()
	_ = listener.Close()
	release := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer slow.Close()
	defer close(release)
	secure := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer secure.Close()
	secure.Config.ErrorLog = nil
	gateway := newTestGateway(t, closed, slow.URL, secure.URL)
	gateway.loopback.Timeout = 200 * time.Millisecond

	for url, want := range map[string]string{closed: "connection refused", slow.URL: "receiver timed out", secure.URL: "TLS certificate verification failed"} {
		if got := gateway.Deliver(context.Background(), attemptFor(t, gateway, url)); !got.Retryable || got.Delivered || got.Error != want || got.HTTPStatus != 0 {
			t.Errorf("%s: %+v", want, got)
		}
	}
	pool := secure.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs
	gateway.loopback.Transport.(*http.Transport).TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
	if got := gateway.Deliver(context.Background(), attemptFor(t, gateway, secure.URL)); !got.Delivered {
		t.Fatalf("trusted TLS receiver: %+v", got)
	}
	if got := classifyError(&net.DNSError{Err: "no such host", Name: "hooks.example.invalid"}); !got.Retryable || got.Error != "DNS lookup failed" {
		t.Fatalf("dns: %+v", got)
	}
}

// An approved name is not enough: the connection itself is checked, so DNS
// cannot steer a loopback destination outward or a remote one to metadata.
func TestConnectionAddressPolicy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	gateway := newTestGateway(t)
	for _, check := range []struct {
		client  *http.Client
		address string
	}{
		{gateway.loopback, "192.0.2.1:80"}, {gateway.loopback, "169.254.169.254:80"}, {gateway.loopback, "0.0.0.0:80"},
		{gateway.remote, "169.254.169.254:443"}, {gateway.remote, "0.0.0.0:443"}, {gateway.remote, "224.0.0.1:443"},
		{gateway.remote, "[fe80::1]:443"}, {gateway.remote, "[::ffff:169.254.169.254]:443"},
	} {
		connection, err := check.client.Transport.(*http.Transport).DialContext(context.Background(), "tcp", check.address)
		if connection != nil {
			_ = connection.Close()
		}
		if !errors.Is(err, errAddressDenied) {
			t.Errorf("%s err=%v", check.address, err)
			continue
		}
		if got := classifyError(err); got.Retryable {
			t.Errorf("%s would be retried", check.address)
		}
	}
	if gateway.loopback.Transport.(*http.Transport).Proxy != nil || gateway.remote.Transport.(*http.Transport).Proxy != nil {
		t.Fatal("ambient proxy configuration is honoured")
	}
}

func TestDeliverSendsOnlyTheEnvelope(t *testing.T) {
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { _ = json.NewDecoder(r.Body).Decode(&body) }))
	defer server.Close()
	gateway := newTestGateway(t, server.URL)
	if got := gateway.Deliver(context.Background(), attemptFor(t, gateway, server.URL)); !got.Delivered {
		t.Fatalf("outcome=%+v", got)
	}
	if len(body) != 7 || body["event_id"] != "event-1" || body["occurred_at"] != "2026-12-27T12:00:00Z" {
		t.Fatalf("body=%v", body)
	}
}
