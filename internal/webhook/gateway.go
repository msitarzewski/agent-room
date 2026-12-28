// Package webhook signs and sends minimal wake-up envelopes to receivers the
// host operator approved. It is the only component that sees signing secrets.
package webhook

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/version"
)

const (
	SignatureHeader         = "X-AgentRoom-Signature"
	TimestampHeader         = "X-AgentRoom-Timestamp"
	DeliveryIDHeader        = "X-AgentRoom-Delivery-Id"
	EventIDHeader           = "X-AgentRoom-Event-Id"
	StandardIDHeader        = "webhook-id"
	StandardTimestampHeader = "webhook-timestamp"
	StandardSignatureHeader = "webhook-signature"

	sendTimeout  = 10 * time.Second
	maxURLLength = 2048
	secretPrefix = "whsec_"
	sealingInfo  = "agent-room webhook signing secret v1"
)

var errAddressDenied = errors.New("destination address is not permitted")

// Gateway enforces the host-owned origin allowlist at subscription time and
// again on every send, so removing an origin stops traffic to it.
type Gateway struct {
	origins  []string
	aead     cipher.AEAD
	loopback *http.Client
	remote   *http.Client
	now      func() time.Time
}

// New derives a dedicated sealing key from the daemon session secret. Rotating
// that secret therefore makes existing subscriptions unusable by design.
func New(sessionSecret []byte, allowedOrigins []string) (*Gateway, error) {
	if len(sessionSecret) < 32 {
		return nil, errors.New("webhook sealing requires a session secret of at least 32 bytes")
	}
	origins := make([]string, 0, len(allowedOrigins))
	for _, value := range allowedOrigins {
		origin, err := ParseOrigin(value)
		if err != nil {
			return nil, err
		}
		origins = append(origins, origin)
	}
	key, err := hkdf.Key(sha256.New, sessionSecret, nil, sealingInfo, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Gateway{
		origins: origins, aead: aead, now: time.Now,
		loopback: newClient(func(address netip.Addr) bool { return address.IsLoopback() }),
		remote: newClient(func(address netip.Addr) bool {
			return !address.IsUnspecified() && !address.IsMulticast() && !address.IsLinkLocalUnicast()
		}),
	}, nil
}

// newClient never follows redirects, never uses an ambient proxy, and checks
// the resolved address of every connection, which also defeats DNS rebinding.
func newClient(permitted func(netip.Addr) bool) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second, Control: func(_, address string, _ syscall.RawConn) error {
		target, err := netip.ParseAddrPort(address)
		if err != nil || !permitted(target.Addr().Unmap()) {
			return errAddressDenied
		}
		return nil
	}}
	return &http.Client{
		Timeout: sendTimeout,
		Transport: &http.Transport{
			DialContext: dialer.DialContext, DisableKeepAlives: true, TLSHandshakeTimeout: 5 * time.Second,
			MaxResponseHeaderBytes: 32 << 10, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// ParseOrigin accepts an exact https origin, or http on loopback only.
func ParseOrigin(value string) (string, error) {
	parsed, err := parseDestination(value)
	if err != nil {
		return "", err
	}
	if parsed.Path != "/" {
		return "", app.Invalid("webhook origin must not contain a path")
	}
	return originOf(parsed), nil
}

// parseDestination returns the canonical form of a permitted URL: lowercase
// scheme and host, no default port, and "/" for an empty path, which is what
// HTTP sends for it. Any other path is preserved because receivers may treat
// different spellings as different routes.
func parseDestination(value string) (*url.URL, error) {
	if value == "" || len(value) > maxURLLength || strings.ContainsFunc(value, func(r rune) bool { return r <= ' ' || r >= 0x7f }) {
		return nil, app.Invalid("webhook URL must be a bounded printable ASCII URL")
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Opaque != "" || parsed.Hostname() == "" {
		return nil, app.Invalid("webhook URL must be absolute")
	}
	if parsed.User != nil || strings.ContainsAny(value, "?#") {
		return nil, app.Invalid("webhook URL must not contain credentials, a query, or a fragment")
	}
	if parsed.Scheme != "https" && (parsed.Scheme != "http" || !isLoopback(parsed.Hostname())) {
		return nil, app.Invalid("webhook URL must use https, or http on loopback only")
	}
	port := parsed.Port()
	parsed.Host = strings.ToLower(parsed.Host)
	if port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil || number == 0 {
			return nil, app.Invalid("webhook URL port is invalid")
		}
		parsed.Host = strings.TrimSuffix(parsed.Host, ":"+port)
		if number != map[string]uint64{"http": 80, "https": 443}[parsed.Scheme] {
			parsed.Host += ":" + strconv.FormatUint(number, 10)
		}
	} else if strings.HasSuffix(parsed.Host, ":") {
		return nil, app.Invalid("webhook URL port is invalid")
	}
	if parsed.Path == "" {
		parsed.Path = "/"
	}
	return parsed, nil
}

func isLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	address, err := netip.ParseAddr(host)
	return err == nil && address.Unmap().IsLoopback()
}

func originOf(parsed *url.URL) string { return parsed.Scheme + "://" + parsed.Host }

// CanonicalDestination validates a URL against the host allowlist and returns
// the spelling to store.
func (g *Gateway) CanonicalDestination(value string) (string, error) {
	parsed, err := g.destination(value)
	if err != nil {
		return "", err
	}
	canonical := parsed.String()
	if len(canonical) > maxURLLength {
		return "", app.Invalid("webhook URL is too long once its path is percent-encoded")
	}
	return canonical, nil
}

func (g *Gateway) destination(value string) (*url.URL, error) {
	parsed, err := parseDestination(value)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(g.origins, originOf(parsed)) {
		return nil, app.Invalid("webhook origin is not approved; the host operator must add it to AGENTROOM_WEBHOOK_ALLOWED_ORIGINS")
	}
	return parsed, nil
}

// NewSecret returns a signing secret for one-time display and its sealed form,
// bound to the subscription so ciphertexts cannot be swapped between rows.
func (g *Gateway) NewSecret(subscriptionID string) (string, []byte, error) {
	random := make([]byte, 32)
	if _, err := rand.Read(random); err != nil {
		return "", nil, err
	}
	nonce := make([]byte, g.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", nil, err
	}
	secret := secretPrefix + base64.StdEncoding.EncodeToString(random)
	return secret, g.aead.Seal(nonce, nonce, []byte(secret), []byte(subscriptionID)), nil
}

func (g *Gateway) openSecret(subscriptionID string, sealed []byte) ([]byte, error) {
	size := g.aead.NonceSize()
	if len(sealed) < size {
		return nil, errors.New("sealed webhook secret is truncated")
	}
	return g.aead.Open(nil, sealed[:size], sealed[size:], []byte(subscriptionID))
}

// Sign covers the timestamp and delivery ID as well as the exact body bytes.
func Sign(secret []byte, timestamp, deliveryID string, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	_, _ = fmt.Fprintf(mac, "%s.%s.", timestamp, deliveryID)
	_, _ = mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

// SignStandard formats a Standard Webhooks v1 signature over
// "<id>.<timestamp>.<body>". Secrets with the whsec_ prefix are base64-decoded
// per the Standard Webhooks specification.
func SignStandard(secret []byte, eventID, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, standardSigningKey(secret))
	_, _ = fmt.Fprintf(mac, "%s.%s.", eventID, timestamp)
	_, _ = mac.Write(body)
	return "v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func standardSigningKey(secret []byte) []byte {
	if encoded, ok := bytes.CutPrefix(secret, []byte(secretPrefix)); ok {
		if decoded, err := base64.StdEncoding.DecodeString(string(encoded)); err == nil && len(decoded) > 0 {
			return decoded
		}
	}
	return secret
}

// Deliver makes exactly one signed attempt. The outcome holds only a bounded
// error class: receiver responses and URLs never reach storage or logs.
func (g *Gateway) Deliver(ctx context.Context, attempt app.WebhookAttempt) app.WebhookOutcome {
	destination, err := g.destination(attempt.URL)
	if err != nil {
		return app.WebhookOutcome{Error: "destination is not approved by the host operator"}
	}
	secret, err := g.openSecret(attempt.Subscription, attempt.SealedSecret)
	if err != nil {
		return app.WebhookOutcome{Error: "signing secret cannot be opened; recreate the subscription"}
	}
	body, err := json.Marshal(attempt.Envelope)
	if err != nil {
		return app.WebhookOutcome{Error: "envelope cannot be encoded"}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, destination.String(), bytes.NewReader(body))
	if err != nil {
		return app.WebhookOutcome{Error: "request cannot be built"}
	}
	timestamp := strconv.FormatInt(g.now().Unix(), 10)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "AgentRoom-Webhook/"+version.Version)
	request.Header.Set(TimestampHeader, timestamp)
	request.Header.Set(DeliveryIDHeader, attempt.DeliveryID)
	request.Header.Set(EventIDHeader, attempt.Envelope.EventID)
	request.Header.Set(SignatureHeader, Sign(secret, timestamp, attempt.DeliveryID, body))
	request.Header.Set(StandardIDHeader, attempt.Envelope.EventID)
	request.Header.Set(StandardTimestampHeader, timestamp)
	request.Header.Set(StandardSignatureHeader, SignStandard(secret, attempt.Envelope.EventID, timestamp, body))
	client := g.remote
	if isLoopback(destination.Hostname()) {
		client = g.loopback
	}
	response, err := client.Do(request)
	if err != nil {
		return classifyError(err)
	}
	_ = response.Body.Close()
	return classifyStatus(response.StatusCode)
}

func classifyStatus(status int) app.WebhookOutcome {
	outcome := app.WebhookOutcome{HTTPStatus: status, Error: "receiver returned HTTP " + strconv.Itoa(status)}
	switch {
	case status >= 200 && status < 300:
		return app.WebhookOutcome{Delivered: true, HTTPStatus: status}
	case status >= 300 && status < 400:
		outcome.Error = "receiver redirect refused (HTTP " + strconv.Itoa(status) + ")"
	case status >= 500, status == http.StatusRequestTimeout, status == http.StatusTooEarly, status == http.StatusTooManyRequests:
		outcome.Retryable = true
	}
	return outcome
}

func classifyError(err error) app.WebhookOutcome {
	outcome := app.WebhookOutcome{Retryable: true, Error: "connection failed"}
	var timeout net.Error
	var lookup *net.DNSError
	var certificate *tls.CertificateVerificationError
	switch {
	case errors.Is(err, errAddressDenied):
		outcome.Retryable, outcome.Error = false, errAddressDenied.Error()
	case errors.As(err, &certificate):
		outcome.Error = "TLS certificate verification failed"
	case errors.As(err, &lookup):
		outcome.Error = "DNS lookup failed"
	case errors.Is(err, syscall.ECONNREFUSED):
		outcome.Error = "connection refused"
	case errors.As(err, &timeout) && timeout.Timeout():
		outcome.Error = "receiver timed out"
	}
	return outcome
}
