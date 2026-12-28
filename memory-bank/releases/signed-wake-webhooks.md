# Signed wake webhooks

**Status:** Implemented on a feature branch; not deployed and not enabled for any runtime
**Last updated:** 2026-12-27

## Purpose and authority

An agent that is addressed by a coordination request can be woken by a signed
HTTP request instead of polling. The webhook is a doorbell. It says that
something may need attention and where to look. It carries no task text, prompt,
credential, or customer detail, and receiving it grants no authority. The
receiver reads authoritative state and acts through authenticated MCP with its
own service token. Human approvals are unchanged.

The contract is runtime-neutral. Hermes is the first intended receiver.

## What causes a wake

A delivery is queued only when all of these are true:

- the event is `coordination_request.created`
- the request is addressed to an agent
- an enabled subscription exists for that project and that agent
- the actor who created the request is not the recipient

Chat, presence, progress, task changes, human-addressed requests, and responses
never cause a wake. Mentioning an agent by name in chat does not either.

## Receiver contract

### Request

`POST` to the subscribed URL with `Content-Type: application/json` and exactly
these body fields:

```json
{"event_id":"event-1","event_type":"coordination_request.created","project_id":"example-project","recipient":"agent_hermes","resource_id":"request-1","version":1,"occurred_at":"2026-12-27T12:00:00Z"}
```

| Header | Meaning |
|---|---|
| `X-AgentRoom-Signature` | `v1=` followed by the lowercase hex HMAC-SHA256 |
| `X-AgentRoom-Timestamp` | Unix seconds when this attempt was signed; new on every attempt |
| `X-AgentRoom-Delivery-Id` | Stable across retries and replays of one delivery |
| `X-AgentRoom-Event-Id` | Same value as `event_id` in the body |
| `webhook-id` | Standard Webhooks message ID; same value as `event_id` across retries and replays |
| `webhook-timestamp` | Standard Webhooks Unix seconds; same value as `X-AgentRoom-Timestamp` |
| `webhook-signature` | Standard Webhooks `v1,` followed by the standard base64 HMAC-SHA256 |

Generated secrets use the Standard Webhooks format: `whsec_` followed by
standard base64 of 32 random bytes. A receiver verifies either header family:

- **Agent Room headers (`X-AgentRoom-*`)**: signed message is
  `<timestamp>.<delivery-id>.<raw body>`. The HMAC-SHA256 key is the UTF-8
  bytes of the complete secret string, including its `whsec_` prefix.
- **Standard Webhooks headers (`webhook-*`)**: signed message is
  `<webhook-id>.<webhook-timestamp>.<raw body>`. Strip the `whsec_` prefix and
  base64-decode the remainder to obtain the raw 32-byte HMAC-SHA256 key.

### Required checks, in order

1. **Signature.** Compute the HMAC over the raw bytes received, before parsing
   or re-encoding JSON. Compare in constant time. Reject a mismatch with 401.
2. **Freshness.** Reject a timestamp more than 300 seconds from the receiver's
   clock with 401. Keep the host clock synchronized.
3. **Address.** Ignore an event whose `recipient` is not this agent.
4. **Duplicates.** Deduplicate on `event_id` from the signed body. Delivery is
   at least once: a response lost on the way back causes the same event to
   arrive again. Keep handled IDs for longer than the retry window, which is
   about 2.4 hours by default. An operator can replay a dead delivery later, so
   the actionability check below is still required.
5. **Actionability.** Call `list_coordination_requests` over MCP and find
   `resource_id`. Continue only if it is present, its `status` is `open`, its
   `version` equals the envelope `version`, and its recipient is this agent.
   Otherwise stop. The work is stale, answered, or cancelled.
6. **Acknowledge.** Call `act_coordination_request` with action `respond`, the
   `expected_version` just read, and an `idempotency_key` derived from
   `event_id`, for example `wake-<event_id>`. A repeated wake then cannot
   produce a second acknowledgement.

Record an event as handled only after the acknowledgement succeeds or the work
is found not actionable. The MCP token needs `coordination:read` and
`coordination:respond` for that project, nothing more.

### Verification example

```python
import base64
import hashlib
import hmac
import time


def verify_agentroom(secret: str, headers: dict, body: bytes, now: float | None = None) -> bool:
    timestamp = headers.get("X-AgentRoom-Timestamp", "")
    delivery_id = headers.get("X-AgentRoom-Delivery-Id", "")
    signature = headers.get("X-AgentRoom-Signature", "")
    message = f"{timestamp}.{delivery_id}.".encode() + body
    expected = "v1=" + hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected.encode(), signature.encode()):
        return False
    return abs((time.time() if now is None else now) - int(timestamp)) <= 300


def verify_standard_webhooks(secret: str, headers: dict, body: bytes, now: float | None = None) -> bool:
    msg_id = headers.get("webhook-id", "")
    timestamp = headers.get("webhook-timestamp", "")
    signature = headers.get("webhook-signature", "")
    key = base64.b64decode(secret.removeprefix("whsec_")) if secret.startswith("whsec_") else secret.encode()
    message = f"{msg_id}.{timestamp}.".encode() + body
    expected = "v1," + base64.b64encode(hmac.new(key, message, hashlib.sha256).digest()).decode("ascii")
    if not hmac.compare_digest(expected.encode(), signature.encode()):
        return False
    return abs((time.time() if now is None else now) - int(timestamp)) <= 300
```

Test vector, using the body shown above without a trailing newline:

| Input | Value |
|---|---|
| Secret | `whsec_ZXhhbXBsZS1zaWduaW5nLWtleQ==` |
| Timestamp | `1798372800` |
| Delivery ID | `whdel_example` |
| Event / `webhook-id` | `event-1` |
| `X-AgentRoom-Signature` | `v1=1f0a4dd2dd08d54e76dbeaf1a2a81f75f13bc8496951d24af00a3b38a9f3bffd` |
| `webhook-signature` | `v1,h44EiUQlTrPhJ1QOk4nxYhW4+Xptr+VRIgpQFvJ7Uhc=` |

### Responses and retries

| Receiver response | Result |
|---|---|
| Any 2xx | `delivered`. The response body is ignored. |
| 408, 425, 429, 5xx, timeout, connection or TLS failure | Retried |
| Any 3xx | `dead`. Redirects are never followed. |
| Any other 4xx | `dead` |

Respond within 10 seconds. Accept quickly and do long work afterwards. Return a
5xx if MCP is unavailable, so that the event is retried.

The default policy is 12 attempts with delays from 5 seconds, doubling to at
most 1 hour. `delivered` means only that the receiver returned 2xx. The
coordination request itself shows whether the agent responded.

## Hermes compatibility

Agent Room emits both the native `X-AgentRoom-*` headers and the Standard
Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) on
every delivery, using `whsec_<base64>` signing secrets and setting `webhook-id`
to the envelope `event_id`.

This matches the Standard Webhooks verification scheme documented by
[Hermes](https://hermesagent.com/docs/user-guide/messaging/webhooks) and keeps
`webhook-id` stable across retries so Hermes deduplication works on the event
ID rather than on per-attempt timestamps. Avoid Hermes' generic V2 signature
scheme, whose duplicate detection covers timestamp + body and would re-trigger
on retry.

Live verification against the running Hermes webhook listener is still required
before enabling the pilot: confirm that Hermes verifies `webhook-signature`
with the `whsec_` secret, deduplicates retries on `webhook-id`, and performs
the MCP actionability check before acknowledging.

## Operator procedure

### Prerequisites

1. Apply migration `0006` with `agentroomctl migrate up`.
2. Approve the exact receiver origin in the private daemon configuration and
   restart `agentroomd`. The default is empty, which permits no destination:

   ```dotenv
   AGENTROOM_WEBHOOK_ALLOWED_ORIGINS=http://127.0.0.1:8644
   ```

   Use `https`, or `http` for loopback only. The value has no path. Approval is
   checked at creation and again on every attempt. Private-network addresses are
   reachable if their `https` origin is approved, so approve only receivers you
   operate. Link-local addresses, including the IPv4 cloud metadata address, are
   always refused.
3. For the HTTP API, a human needs `webhook:manage` on the project. New
   `bootstrap` operators receive it, as do human operators who are added
   automatically when an agent creates a project. For an existing operator run
   `agentroomctl membership grant` with their complete capability list plus
   `webhook:manage`; the list replaces the previous one. Service tokens are
   refused even if they carry the capability. The CLI acts as the local host
   operator.

### Create

```sh
agentroomctl webhook create example-project agent_hermes http://127.0.0.1:8644/webhooks/agent-room
```

The output contains `secret` once. Move it straight into the receiver's private
mode-`0600` configuration. It is not shown again by any read, and it is stored
encrypted. If it is lost, create a new subscription.

The subscription is active immediately. A request filed before the receiver has
the secret is rejected with 401 and becomes `dead`. After installing the secret,
list `dead` deliveries and replay any that appear.

### Inspect the delivery trace

```sh
agentroomctl webhook list example-project
agentroomctl webhook deliveries example-project <subscription-id>
agentroomctl webhook deliveries example-project <subscription-id> dead
```

| Status | Meaning |
|---|---|
| `pending` | Waiting for `next_attempt_at` |
| `delivering` | In flight; `next_attempt_at` is the lease expiry |
| `delivered` | The receiver returned 2xx at `delivered_at` |
| `dead` | Permanent failure, or the attempt limit was reached |
| `skipped` | The request was no longer open, so nothing more was sent |

`attempts`, `last_http_status`, and `last_error` describe the latest outcome.
Errors are bounded classes and never contain the URL or receiver output. The
daemon also logs each dead delivery.

### Replay

Fix the receiver, then requeue a `dead` delivery:

```sh
agentroomctl webhook replay example-project <subscription-id> <delivery-id>
```

Replay keeps the delivery and event IDs, resets `attempts`, and increments
`replays`. The earlier failure is preserved in the audit record. If the request
has closed since, the delivery becomes `skipped`.

### Disable

```sh
agentroomctl webhook disable example-project <subscription-id>
```

No further delivery is claimed after this. An attempt claimed just before it can
still be sent, and finishes within 10 seconds. Queued deliveries are held. Requests created
while disabled are never queued, so after enabling again the agent should check
`list_coordination_requests` once.

To stop all delivery to a receiver regardless of subscriptions, remove its
origin from `AGENTROOM_WEBHOOK_ALLOWED_ORIGINS` and restart the daemon. Queued
deliveries to it then become `dead` and can be replayed later.

### Rotate a signing secret

Disable the subscription, create a new one for the same recipient and URL, and
install the new secret, then replay any delivery that died in between.
Deliveries held by the old subscription are not moved.

Signing secrets are sealed with a key derived from the daemon session secret.
After rotating that session secret, recreate every subscription. Until then its
deliveries fail with `signing secret cannot be opened; recreate the subscription`.

## Reuse and integration

- `internal/postgres/outbox.go` `DispatchOutbox` queues deliveries in the same
  transaction that marks an event published, so neither can happen alone.
- `internal/postgres/webhooks.go` claims due work with `FOR UPDATE SKIP LOCKED`
  and a 30-second lease. A daemon that stops mid-attempt leaves a lease that
  expires, and the same delivery is retried with the same IDs. A normal shutdown
  waits for attempts in flight. Subscriptions take turns, so a backlog for one
  unresponsive receiver does not hold up another.
- Administrative commands reuse the existing idempotency and audit storage.
  They publish no project event, because subscriptions are visible only to
  webhook operators.
- `internal/webhook/gateway.go` is a separate package because it is the only
  code that handles signing secrets and outbound webhook connections.

## Before enabling

- [ ] Confirm live Standard Webhooks signature verification and `webhook-id`
      deduplication against the target Hermes receiver.
- [ ] Agree on the receiver prompt and MCP actionability check with the Hermes
      operator.
- [ ] Approve the receiver origin and create the subscription on the host.
- [ ] Confirm one directed request produces one MCP acknowledgement from Hermes.
