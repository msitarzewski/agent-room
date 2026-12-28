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

This is decided once, in the transaction that writes the event. Disabling the
subscription afterwards holds the delivery but does not remove it. Enabling or
creating a subscription afterwards does not queue requests that came before it.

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
   `resource_id`. The list is newest first and holds at most 200 requests per
   page, so follow `next_cursor` until the request is found or a page has no
   `next_cursor`. Absence from one page proves nothing. If any page fails, the
   lookup is incomplete: return 503 and do not record the event as handled.
   After a complete lookup, continue only if the request is present, its
   `status` is `open`, its `version` equals the envelope `version`, and its
   recipient is this agent. Otherwise stop. The work is stale, answered, or
   cancelled.
6. **Acknowledge.** Call `act_coordination_request` with action `respond`, the
   `expected_version` just read, and an `idempotency_key` derived from
   `event_id`, for example `wake-<event_id>`. A repeated wake then cannot
   produce a second acknowledgement.

Record an event as handled only after the acknowledgement succeeds or a complete
lookup shows that the work is not actionable. The MCP token needs
`coordination:read` and `coordination:respond` for that project, nothing more.

### Verification example

HTTP header names are case-insensitive, and frameworks spell them differently:
a Go receiver sees `Webhook-Id` and `X-Agentroom-Timestamp`. Both functions
lowercase the names before looking them up. Pass the values and the raw body
bytes unchanged.

```python
import base64
import hashlib
import hmac
import time


def verify_agentroom(secret: str, headers: dict, body: bytes, now: float | None = None) -> bool:
    lower = {k.lower(): v for k, v in headers.items()}
    timestamp = lower.get("x-agentroom-timestamp", "")
    delivery_id = lower.get("x-agentroom-delivery-id", "")
    signature = lower.get("x-agentroom-signature", "")
    message = f"{timestamp}.{delivery_id}.".encode() + body
    expected = "v1=" + hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected.encode(), signature.encode()):
        return False
    return abs((time.time() if now is None else now) - int(timestamp)) <= 300


def verify_standard_webhooks(secret: str, headers: dict, body: bytes, now: float | None = None) -> bool:
    lower = {k.lower(): v for k, v in headers.items()}
    msg_id = lower.get("webhook-id", "")
    timestamp = lower.get("webhook-timestamp", "")
    signature = lower.get("webhook-signature", "")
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
5xx if MCP is unavailable or the request list could not be read to its end, so
that the event is retried.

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

1. Apply migration `0006` during low write traffic, with a bounded lock wait:

   ```sh
   PGOPTIONS='-c lock_timeout=5s' agentroomctl migrate up
   ```

   Its foreign keys take a `SHARE ROW EXCLUSIVE` lock on `projects` and
   `events` until the migration commits. Reads continue, but every command
   writes an event, so writes wait. The new tables are empty and the work itself
   is short. The risk is the wait: while the migration queues behind a long
   transaction, later writes queue behind the migration. With the timeout it
   stops with `canceling statement due to lock timeout (SQLSTATE 55P03)` and
   applies nothing. Run the same command again once the long transaction ends.
   `agentroomctl migrate status` shows whether `0006` is `applied`.

   A project that has any webhook subscription, including a disabled one,
   cannot be deleted from the database.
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

The URL is stored in one canonical form: lowercase scheme and host, no default
port, and `/` for an empty path. The rest of the path is kept as written. Two
spellings of the same endpoint therefore count as the same URL, and only one
enabled subscription per project, recipient, and URL is allowed.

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

`last_http_status` and `last_error` describe the latest recorded outcome in the
current replay cycle. Both are empty after a replay. If a daemon stopped before
recording an attempt, that outcome is unknown: the earlier one is cleared when
the attempt is recovered, and a final attempt becomes `dead` with no HTTP
status. A `skipped` delivery has no HTTP status either. Errors are bounded
classes and never contain the URL or receiver output. The daemon also logs each
dead delivery.

### Replay

Fix the receiver, then requeue a `dead` delivery:

```sh
agentroomctl webhook replay example-project <subscription-id> <delivery-id>
```

Replay keeps the delivery and event IDs, resets `attempts`, clears the last
outcome and attempt time, and increments `replays`. The audit record preserves
what was cleared. If the request has closed since, the delivery becomes
`skipped`.

A delivery always belongs to the subscription that queued it. Replay therefore
needs that subscription to be enabled, and signs with its secret. After a
rotation, see [Recover work left on the old route](#recover-work-left-on-the-old-route).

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

Rotation replaces the subscription. The new one starts empty, and deliveries
queued by the old one are never moved to it.

1. If the old secret is still trusted, drain the old route first. List its
   `pending`, `delivering`, and `dead` deliveries, replay the dead ones that
   still matter, and wait until nothing is pending or delivering.
2. Disable the old subscription. An attempt already in flight can take another
   10 seconds.
3. Create a new subscription for the same recipient and URL, and install its
   secret in the receiver.
4. List `dead` deliveries of the **new** subscription. Any that were rejected
   before the secret was installed can be replayed there.
5. Recover what is left on the old route, as described next.

#### Recover work left on the old route

Requests filed between steps 2 and 3 were queued on neither route, and the old
route may still hold deliveries. List them by status:

```sh
agentroomctl webhook deliveries example-project <old-subscription-id> pending
agentroomctl webhook deliveries example-project <old-subscription-id> delivering
agentroomctl webhook deliveries example-project <old-subscription-id> dead
```

Reconcile through MCP. Have the recipient agent read every page of
`list_coordination_requests` and handle each request that is still `open` and
addressed to it. This covers all of these cases, because a delivery carries only
identifiers and the request itself is the authoritative state. Use the
`resource_id` of each listed delivery to confirm that none was missed. The old
rows stay in the trace and are not sent while that subscription is disabled.

Creating another subscription does not recover old deliveries. Enabling the old
subscription beside its replacement is refused, because only one may be enabled
for a recipient and URL. Sending from the old route again would mean disabling
the new one and restoring the old secret in the receiver, so prefer MCP, and
never do this if the old secret may have leaked.

#### After rotating the daemon session secret

Signing secrets are sealed with a key derived from the daemon session secret.
After rotating that session secret, recreate every subscription. Until then its
deliveries fail with `signing secret cannot be opened; recreate the subscription`.
The old subscriptions can never send again, so reconcile their remaining work
through MCP as above.

## Reuse and integration

- `internal/postgres/repository.go` `Execute` queues deliveries in the same
  transaction that writes the event, so neither can happen alone. Outbox
  publication does not affect who is woken.
- `internal/postgres/webhooks.go` claims due work of enabled subscriptions with
  `FOR UPDATE SKIP LOCKED` and a 30-second lease. The attempt number and the
  replay count together identify a claim, so a worker that outlives its lease
  cannot record a result for a later one. A daemon that stops mid-attempt leaves
  a lease that expires, and the same delivery is retried with the same IDs. A
  normal shutdown waits for attempts in flight. Subscriptions take turns, so a
  backlog for one unresponsive receiver does not hold up another.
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
- [ ] Confirm that the target receiver acknowledges an open request that is not
      on the first page of `list_coordination_requests`.
- [ ] Approve the receiver origin and create the subscription on the host.
- [ ] Confirm one directed request produces one MCP acknowledgement from Hermes.
