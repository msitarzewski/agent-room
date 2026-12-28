package webhook

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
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

// The vectors are published in the receiver contract so any runtime can check
// its verifier against them.
func TestSignMatchesPublishedVector(t *testing.T) {
	secret := []byte("whsec_ZXhhbXBsZS1zaWduaW5nLWtleQ==")
	body := []byte(`{"event_id":"event-1","event_type":"coordination_request.created","project_id":"example-project","recipient":"agent_hermes","resource_id":"request-1","version":1,"occurred_at":"2026-12-27T12:00:00Z"}`)
	got := Sign(secret, "1798372800", "whdel_example", body)
	if want := "v1=1f0a4dd2dd08d54e76dbeaf1a2a81f75f13bc8496951d24af00a3b38a9f3bffd"; got != want {
		t.Fatalf("signature=%s want %s", got, want)
	}
	gotStandard := SignStandard(secret, "event-1", "1798372800", body)
	if want := "v1,h44EiUQlTrPhJ1QOk4nxYhW4+Xptr+VRIgpQFvJ7Uhc="; gotStandard != want {
		t.Fatalf("standard signature=%s want %s", gotStandard, want)
	}
	if raw := SignStandard([]byte("example-signing-key"), "event-1", "1798372800", body); raw != gotStandard {
		t.Fatalf("raw key standard signature=%s want %s", raw, gotStandard)
	}
}

func TestDestinationPolicy(t *testing.T) {
	gateway := newTestGateway(t, "http://127.0.0.1:8644", "http://[::1]:8644/", "http://localhost:8644", "https://Hooks.Example.Invalid")
	for _, allowed := range []string{
		"http://127.0.0.1:8644/webhooks/agent-room", "http://[::1]:8644/x", "http://LOCALHOST:8644", "https://hooks.example.invalid/a", "https://hooks.example.invalid:443/a",
	} {
		if _, err := gateway.CanonicalDestination(allowed); err != nil {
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
		if _, err := gateway.CanonicalDestination(denied); !errors.As(err, &validation) {
			t.Errorf("%q was not rejected as invalid: %v", denied, err)
		}
	}
	if _, err := newTestGateway(t).CanonicalDestination("http://127.0.0.1:8644/"); err == nil {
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

// Uniqueness of enabled subscriptions is enforced on this text, so spellings
// that reach the same endpoint must agree and distinct paths must not.
func TestCanonicalDestinationHasOneSpellingPerEndpoint(t *testing.T) {
	gateway := newTestGateway(t, "http://127.0.0.1:8644", "http://[::1]", "HTTP://LocalHost:80", "https://hooks.example.invalid:443", "https://hooks.example.invalid:8443")
	for submitted, want := range map[string]string{
		"HTTPS://Hooks.Example.Invalid:443/Agent/Room": "https://hooks.example.invalid/Agent/Room",
		"https://hooks.example.invalid:0443/a":         "https://hooks.example.invalid/a",
		"https://hooks.example.invalid:8443/a":         "https://hooks.example.invalid:8443/a",
		"https://hooks.example.invalid":                "https://hooks.example.invalid/",
		"https://hooks.example.invalid/":               "https://hooks.example.invalid/",
		"http://localhost:80/a/":                       "http://localhost/a/",
		"http://[::1]:80/a":                            "http://[::1]/a",
		"http://127.0.0.1:8644//a/../b%2Fc%2f:80":      "http://127.0.0.1:8644//a/../b%2Fc%2f:80",
	} {
		got, err := gateway.CanonicalDestination(submitted)
		if err != nil || got != want {
			t.Errorf("%s became %q, want %q (err=%v)", submitted, got, want, err)
		}
		if again, err := gateway.CanonicalDestination(got); err != nil || again != got {
			t.Errorf("%s is not stable: %q err=%v", got, again, err)
		}
	}
	// The stored form must itself pass the length check applied on every send.
	var validation app.ValidationError
	if _, err := gateway.CanonicalDestination("https://hooks.example.invalid/" + strings.Repeat(`"`, 1500)); !errors.As(err, &validation) {
		t.Fatalf("a URL that outgrows the limit when encoded was accepted: %v", err)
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
	encoded, ok := strings.CutPrefix(secret, secretPrefix)
	if !ok {
		t.Fatalf("secret=%q missing %q prefix", secret, secretPrefix)
	}
	if decoded, err := base64.StdEncoding.DecodeString(encoded); err != nil || len(decoded) != 32 {
		t.Fatalf("decoded secret len=%d err=%v", len(decoded), err)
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

// The receiver contract publishes Python verifiers. This runs that exact text
// against a delivery captured by a Go receiver, whose header names arrive in
// canonical form (Webhook-Id, X-Agentroom-Timestamp).
func TestPublishedPythonExamplesVerifyADelivery(t *testing.T) {
	document, err := os.ReadFile("../../memory-bank/releases/signed-wake-webhooks.md")
	if err != nil {
		t.Fatal(err)
	}
	_, rest, found := strings.Cut(string(document), "```python\n")
	example, _, closed := strings.Cut(rest, "```")
	if !found || !closed {
		t.Fatal("the receiver contract has no Python example")
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Fatalf("python3 is required to check the published examples: %v", err)
	}

	var header http.Header
	var body []byte
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		header = r.Header.Clone()
		body, _ = io.ReadAll(r.Body)
	}))
	defer server.Close()
	gateway := newTestGateway(t, server.URL)
	attempt := attemptFor(t, gateway, server.URL)
	secret, err := gateway.openSecret(attempt.Subscription, attempt.SealedSecret)
	if err != nil {
		t.Fatal(err)
	}
	if got := gateway.Deliver(context.Background(), attempt); !got.Delivered {
		t.Fatalf("outcome=%+v", got)
	}

	spell := func(name func(string) string) map[string]string {
		headers := map[string]string{}
		for key, values := range header {
			headers[name(key)] = values[0]
		}
		return headers
	}
	captured := spell(func(key string) string { return key })
	for _, name := range []string{"Webhook-Id", "Webhook-Timestamp", "Webhook-Signature", "X-Agentroom-Timestamp", "X-Agentroom-Delivery-Id", "X-Agentroom-Signature"} {
		if captured[name] == "" {
			t.Fatalf("captured headers=%v lack %s", captured, name)
		}
	}
	type check struct {
		Name    string            `json:"name"`
		Secret  string            `json:"secret"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
		Late    int               `json:"late"`
		Want    bool              `json:"want"`
	}
	input, err := json.Marshal([]check{
		{"captured", string(secret), captured, string(body), 0, true},
		{"lowercase", string(secret), spell(strings.ToLower), string(body), 0, true},
		{"uppercase", string(secret), spell(strings.ToUpper), string(body), 0, true},
		{"altered body", string(secret), captured, string(body) + " ", 0, false},
		{"wrong secret", "whsec_" + base64.StdEncoding.EncodeToString(make([]byte, 32)), captured, string(body), 0, false},
		{"stale", string(secret), captured, string(body), 301, false},
		{"unsigned", string(secret), map[string]string{}, string(body), 0, false},
	})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command(python, "-I", "-c", example+`
import json
import sys

for check in json.load(sys.stdin):
    for verify in (verify_agentroom, verify_standard_webhooks):
        sent = int({k.lower(): v for k, v in check["headers"].items()}.get("webhook-timestamp", "0"))
        got = verify(check["secret"], check["headers"], check["body"].encode(), now=sent + check["late"])
        if got is not check["want"]:
            print(f"{verify.__name__}: {check['name']}: got {got}")
print("checked")
`)
	command.Stdin = bytes.NewReader(input)
	output, err := command.CombinedOutput()
	if err != nil || strings.TrimSpace(string(output)) != "checked" {
		t.Fatalf("published examples failed: err=%v\n%s", err, output)
	}
}

func TestDeliverSendsOnlyTheEnvelope(t *testing.T) {
	type captured struct {
		headers http.Header
		body    []byte
	}
	var deliveries []captured
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		deliveries = append(deliveries, captured{headers: r.Header.Clone(), body: raw})
	}))
	defer server.Close()
	gateway := newTestGateway(t, server.URL)
	secret, sealed, err := gateway.NewSecret("whsub_test")
	if err != nil {
		t.Fatal(err)
	}
	attempt := app.WebhookAttempt{
		DeliveryID: "whdel_test", Subscription: "whsub_test", Attempt: 1, URL: server.URL, SealedSecret: sealed,
		Envelope: domain.WebhookEnvelope{EventID: "event-1", EventType: domain.WebhookCoordinationCreated, ProjectID: "project",
			Recipient: "agent_hermes", ResourceID: "request-1", Version: 1, OccurredAt: time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)},
	}
	clock := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	gateway.now = func() time.Time { return clock }
	if got := gateway.Deliver(context.Background(), attempt); !got.Delivered {
		t.Fatalf("first outcome=%+v", got)
	}
	clock = clock.Add(15 * time.Second)
	attempt.Attempt = 2
	if got := gateway.Deliver(context.Background(), attempt); !got.Delivered {
		t.Fatalf("retry outcome=%+v", got)
	}
	if len(deliveries) != 2 {
		t.Fatalf("deliveries=%d", len(deliveries))
	}
	var body map[string]any
	if err := json.Unmarshal(deliveries[0].body, &body); err != nil {
		t.Fatal(err)
	}
	if len(body) != 7 || body["event_id"] != "event-1" || body["occurred_at"] != "2026-12-27T12:00:00Z" {
		t.Fatalf("body=%v", body)
	}
	for index, delivery := range deliveries {
		timestamp := delivery.headers.Get(TimestampHeader)
		if delivery.headers.Get(StandardIDHeader) != "event-1" ||
			delivery.headers.Get(StandardTimestampHeader) != timestamp ||
			delivery.headers.Get(SignatureHeader) != Sign([]byte(secret), timestamp, "whdel_test", delivery.body) ||
			delivery.headers.Get(StandardSignatureHeader) != SignStandard([]byte(secret), "event-1", timestamp, delivery.body) {
			t.Fatalf("delivery %d headers=%v", index, delivery.headers)
		}
	}
	if deliveries[0].headers.Get(StandardIDHeader) != deliveries[1].headers.Get(StandardIDHeader) ||
		deliveries[0].headers.Get(StandardTimestampHeader) == deliveries[1].headers.Get(StandardTimestampHeader) ||
		deliveries[0].headers.Get(StandardSignatureHeader) == deliveries[1].headers.Get(StandardSignatureHeader) {
		t.Fatalf("retry header progression invalid: first=%v second=%v", deliveries[0].headers, deliveries[1].headers)
	}
}
