//go:build integration

package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/artifacts"
	"github.com/msitarzewski/agent-room/internal/auth"
	"github.com/msitarzewski/agent-room/internal/domain"
	"github.com/msitarzewski/agent-room/internal/postgres"
	"github.com/msitarzewski/agent-room/internal/realtime"
)

const httpAPITestSuiteLock = int64(671327102)

func TestServerAndMCPIntegrationBoundaries(t *testing.T) {
	databaseURL := os.Getenv("AGENTROOM_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Fatal("AGENTROOM_TEST_DATABASE_URL is required for HTTP API integration tests")
	}
	ctx := context.Background()
	repository, err := postgres.Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(repository.Close)
	lockConnection, err := repository.Pool().Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConnection.Exec(ctx, "SELECT pg_advisory_lock($1)", httpAPITestSuiteLock); err != nil {
		lockConnection.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConnection.Exec(context.Background(), "SELECT pg_advisory_unlock($1)", httpAPITestSuiteLock)
		lockConnection.Release()
	})
	if err := postgres.Migrate(ctx, repository.Pool()); err != nil {
		t.Fatal(err)
	}
	var databaseName string
	if err := repository.Pool().QueryRow(ctx, "SELECT current_database()").Scan(&databaseName); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(databaseName, "_test") {
		t.Fatalf("refusing HTTP API setup against non-test database %q", databaseName)
	}
	reset := `TRUNCATE brief_acknowledgements,brief_cursors,oidc_states,web_sessions,service_tokens,
		project_memberships,user_accounts,run_control_outbox,event_outbox,command_results,
		audit_records,events,resources,projects RESTART IDENTITY CASCADE`
	if _, err := repository.Pool().Exec(ctx, reset); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = repository.Pool().Exec(context.Background(), reset) })

	const projectID = "httpapi-integration"
	const origin = "http://127.0.0.1"
	passwordHash, err := auth.HashPassword("httpapi integration password")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Pool().Exec(ctx, "INSERT INTO projects(id,name) VALUES($1,$2)", projectID, "HTTP API Integration"); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Pool().Exec(ctx, `
		INSERT INTO user_accounts(id,username,password_hash,display_name,capabilities)
		VALUES('httpapi-operator','operator',$1,'HTTP API Operator',ARRAY[
			'project:all','resource:read','resource:write','event:read','overview:read',
			'task:transition','attention:manage','claim:review','approval:request',
			'approval:decide','run:pause','run:cancel'
		]::text[])`,
		passwordHash,
	); err != nil {
		t.Fatal(err)
	}

	authManager, err := auth.New(
		ctx, repository.Pool(), []byte("httpapi integration session secret"),
		false, origin, "", "", "", "",
	)
	if err != nil {
		t.Fatal(err)
	}
	service := app.NewService(repository, nil)
	setupActor := app.Actor{ID: "setup", Capabilities: map[string]struct{}{"resource:write": {}}}
	for index, resource := range []struct {
		kind  domain.ResourceType
		value any
	}{
		{domain.ResourceTask, domain.Task{Base: domain.Base{ID: "task-http"}, Title: "HTTP task", Status: "ready", Priority: "normal", Dependencies: []string{}}},
		{domain.ResourceTask, domain.Task{Base: domain.Base{ID: "task-mcp"}, Title: "MCP task", Status: "ready", Priority: "normal", Dependencies: []string{}}},
		{domain.ResourceRun, domain.Run{Base: domain.Base{ID: "run-http"}, AgentID: "agent-http", Status: "running", Capabilities: []string{"run:pause", "run:cancel"}}},
		{domain.ResourceAttention, domain.Attention{Base: domain.Base{ID: "attention-http"}, Kind: "review", Severity: "high", Title: "Review", Status: "open"}},
		{domain.ResourceClaim, domain.Claim{Base: domain.Base{ID: "claim-http"}, TaskID: "task-http", AgentID: "agent-http", Status: "pending"}},
	} {
		if _, err := service.Create(ctx, setupActor, resource.kind, projectID, "seed-"+strconv.Itoa(index), resource.value, "test"); err != nil {
			t.Fatal(err)
		}
	}
	store, err := artifacts.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := New(
		service, authManager, realtime.NewHub(), nil, store, 1<<20, 1<<20,
		origin, []string{origin}, []string{"192.0.2.0/24"}, true,
	)
	public := httptest.NewServer(server.Handler())
	defer public.Close()
	adapter := httptest.NewServer(server.AdapterHandler())
	defer adapter.Close()

	login := rawRequest(t, http.MethodPost, public.URL+"/api/v1/auth/dev-login", strings.NewReader(
		`{"username":"operator","password":"httpapi integration password"}`,
	), map[string]string{"Content-Type": "application/json"}, nil)
	if login.StatusCode != http.StatusOK {
		t.Fatalf("dev login status=%d body=%s", login.StatusCode, readBody(login))
	}
	var loggedIn auth.Session
	if err := json.NewDecoder(login.Body).Decode(&loggedIn); err != nil {
		t.Fatal(err)
	}
	var sessionCookie *http.Cookie
	for _, cookie := range login.Cookies() {
		if cookie.Name == auth.DevCookieName {
			sessionCookie = cookie
		}
	}
	if sessionCookie == nil || loggedIn.CSRFToken == "" {
		t.Fatalf("login cookie=%v session=%+v", sessionCookie, loggedIn)
	}
	mutationHeaders := func(idempotency string, version int64) map[string]string {
		headers := map[string]string{
			"Content-Type": "application/json", "Origin": origin,
			"X-CSRF-Token": loggedIn.CSRFToken, "Idempotency-Key": idempotency,
		}
		if version > 0 {
			headers["If-Match"] = strconv.FormatInt(version, 10)
		}
		return headers
	}
	api := func(method, path string, body io.Reader, headers map[string]string) *http.Response {
		return rawRequest(t, method, public.URL+path, body, headers, sessionCookie)
	}

	t.Run("workspace snapshot and long stream replay stay complete", func(t *testing.T) {
		const workspaceProject = "workspace-http"
		if _, err := repository.Pool().Exec(ctx, `INSERT INTO projects(id,name) VALUES($1,'HTTP workspace')`, workspaceProject); err != nil {
			t.Fatal(err)
		}
		ingester := app.Actor{ID: "sentry-http", Capabilities: map[string]struct{}{"event:ingest": {}, "source:sentry": {}}}
		events := make([]domain.Event, 1101)
		for index := range events {
			payload, _ := json.Marshal(domain.TaskObservation{ExternalID: fmt.Sprintf("task-%d", index), Title: "Observed HTTP task", Status: "working"})
			events[index] = domain.Event{ProjectID: workspaceProject, Type: "task.observed", SubjectType: domain.ResourceTask, SubjectID: "source-task", SourceSystem: "sentry", SourceEventID: fmt.Sprintf("http-scan-%d", index), SourceSequence: 1, Payload: payload}
		}
		if err := service.Ingest(ctx, ingester, events); err != nil {
			t.Fatal(err)
		}
		response := api(http.MethodGet, "/api/v1/workspace?project_id="+workspaceProject, nil, nil)
		if response.StatusCode != http.StatusOK {
			t.Fatalf("workspace status=%d body=%s", response.StatusCode, readBody(response))
		}
		defer response.Body.Close()
		var snapshot app.WorkspaceSnapshot
		if err := json.NewDecoder(response.Body).Decode(&snapshot); err != nil {
			t.Fatal(err)
		}
		if len(snapshot.Resources.Tasks) != 1101 || snapshot.Cursor == 0 || len(snapshot.Sources) != 1 || snapshot.Sources[0].System != "sentry" || snapshot.Resources.Approvals == nil || snapshot.Resources.Agents == nil {
			t.Fatalf("workspace tasks=%d cursor=%d sources=%+v", len(snapshot.Resources.Tasks), snapshot.Cursor, snapshot.Sources)
		}
		unauthenticated := rawRequest(t, http.MethodGet, public.URL+"/api/v1/workspace?project_id="+workspaceProject, nil, nil, nil)
		expectHTTPProblem(t, unauthenticated, http.StatusUnauthorized, "authentication_required")
		missingProject := api(http.MethodGet, "/api/v1/workspace", nil, nil)
		expectHTTPProblem(t, missingProject, http.StatusBadRequest, "project_required")
		if _, err := repository.Pool().Exec(ctx, `INSERT INTO user_accounts(id,username,display_name,capabilities) VALUES('workspace-scoped','workspace-scoped','Scoped',ARRAY['task:read']::text[]); INSERT INTO project_memberships(project_id,user_id,capabilities) VALUES('workspace-http','workspace-scoped',ARRAY['task:read']::text[])`); err != nil {
			t.Fatal(err)
		}
		_, token, err := authManager.CreateSession(ctx, auth.User{ID: "workspace-scoped", Username: "workspace-scoped", DisplayName: "Scoped", Capabilities: []string{"task:read"}}, "")
		if err != nil {
			t.Fatal(err)
		}
		limitedCookie := &http.Cookie{Name: auth.DevCookieName, Value: token}
		limited := rawRequest(t, http.MethodGet, public.URL+"/api/v1/workspace?project_id="+workspaceProject, nil, nil, limitedCookie)
		expectHTTPProblem(t, limited, http.StatusForbidden, "capability_denied")
		crossProject := rawRequest(t, http.MethodGet, public.URL+"/api/v1/workspace?project_id="+projectID, nil, nil, limitedCookie)
		expectHTTPProblem(t, crossProject, http.StatusForbidden, "capability_denied")
		streamContext, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		connection, response, err := websocket.Dial(streamContext, "ws"+strings.TrimPrefix(public.URL, "http")+"/api/v1/stream?project_id="+workspaceProject+"&after=0", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {sessionCookie.String()}, "Origin": {origin}}})
		if err != nil {
			if response != nil {
				t.Fatalf("long-replay websocket status=%d body=%s err=%v", response.StatusCode, readBody(response), err)
			}
			t.Fatal(err)
		}
		defer connection.CloseNow()
		_, message, err := connection.Read(streamContext)
		if err != nil {
			t.Fatal(err)
		}
		var value realtime.Message
		if err := json.Unmarshal(message, &value); err != nil {
			t.Fatal(err)
		}
		if value.Type != "resync_required" {
			t.Fatalf("long backlog silently truncated: %s", message)
		}
		connection.CloseNow()
		for iteration := 0; iteration < 8; iteration++ {
			idle, handshake, err := websocket.Dial(streamContext, "ws"+strings.TrimPrefix(public.URL, "http")+"/api/v1/stream?project_id="+workspaceProject+"&after="+strconv.FormatInt(snapshot.Cursor, 10), &websocket.DialOptions{
				HTTPHeader: http.Header{"Cookie": {sessionCookie.String()}, "Origin": {origin}}, CompressionMode: websocket.CompressionContextTakeover,
			})
			if err != nil {
				if handshake != nil {
					t.Fatalf("idle reconnect %d status=%d err=%v", iteration, handshake.StatusCode, err)
				}
				t.Fatal(err)
			}
			if extensions := handshake.Header.Get("Sec-WebSocket-Extensions"); extensions != "" {
				idle.CloseNow()
				t.Fatalf("control stream negotiated compression: %s", extensions)
			}
			idle.CloseNow()
			deadline := time.Now().Add(time.Second)
			for {
				server.limits.mu.Lock()
				remaining := server.limits.sockets["httpapi-operator:"+workspaceProject]
				server.limits.mu.Unlock()
				if remaining == 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("idle peer disconnect retained %d socket slots", remaining)
				}
				time.Sleep(time.Millisecond)
			}
		}
	})

	t.Run("timeline pages start at newest and filter the full project history", func(t *testing.T) {
		const project = "timeline-paging"
		for _, key := range []string{project, "timeline-other"} {
			if _, err := repository.EnsureProject(ctx, key, "Timeline paging"); err != nil {
				t.Fatal(err)
			}
		}
		seed := func(project, id string) {
			t.Helper()
			_, err := service.Create(ctx, setupActor, domain.ResourceTask, project, "seed-"+id, domain.Task{Base: domain.Base{ID: id}, Title: "Timeline task", Status: "ready", Priority: "normal"}, "")
			if err != nil {
				t.Fatal(err)
			}
		}
		for _, id := range []string{"earliest", "task-mcp", "third", "fourth"} {
			seed(project, id)
		}
		seed("timeline-other", "timeline-other-task")
		seed(project, "timeline_%new")
		getPage := func(parameters string) app.EventPage {
			t.Helper()
			resp := api(http.MethodGet, "/api/v1/events?project_id="+project+"&order=desc&"+parameters, nil, nil)
			defer resp.Body.Close()
			var page app.EventPage
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s status %d", parameters, resp.StatusCode)
			}
			if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
				t.Fatal(err)
			}
			return page
		}
		newest := getPage("limit=2")
		if len(newest.Items) != 2 || newest.Items[0].SubjectID != "timeline_%new" || newest.Items[1].SubjectID != "fourth" || newest.NextCursor != newest.Items[1].Cursor {
			t.Fatalf("initial page: %+v", newest)
		}
		seed(project, "timeline-later")
		older := getPage("limit=2&cursor=" + strconv.FormatInt(newest.NextCursor, 10))
		if len(older.Items) != 2 || older.Items[0].SubjectID != "third" || older.Items[1].SubjectID != "task-mcp" || older.NextCursor != older.Items[1].Cursor {
			t.Fatalf("older page: %+v", older)
		}
		for q, subject := range map[string]string{"TaSk-McP": "task-mcp", "_%": "timeline_%new", "TASK.CREATED": "timeline-later", "SeTuP": "timeline-later", "TaSk": "timeline-later"} {
			page := getPage("limit=1&q=" + url.QueryEscape(q))
			if len(page.Items) != 1 || page.Items[0].SubjectID != subject {
				t.Fatalf("q=%q: %+v", q, page)
			}
		}
		if page := getPage("q=timeline-other-task"); page.Items == nil || len(page.Items) != 0 || page.NextCursor != 0 {
			t.Fatalf("project scope: %+v", page)
		}
		insert := func(project, id, eventType string, at time.Time, subject domain.ResourceType, payload string) int64 {
			t.Helper()
			var cursor int64
			err := repository.Pool().QueryRow(ctx, `INSERT INTO events(id,project_id,event_type,subject_type,subject_id,actor_id,occurred_at,schema_version,payload)
				VALUES($1,$2,$3,$4,$1,'importer',$5,1,$6) RETURNING cursor`, id, project, eventType, subject, at, payload).Scan(&cursor)
			if err != nil {
				t.Fatal(err)
			}
			return cursor
		}
		stamp := time.Date(2021, 5, 6, 7, 8, 9, 0, time.UTC)
		const observed = "project.observed"
		a := insert(project, "import-a", observed, stamp, domain.ResourceProject, "{}")
		b := insert(project, "import-b", observed, stamp, domain.ResourceProject, "{}")
		c := insert(project, "import-c", observed, stamp.Add(time.Hour), domain.ResourceProject, "{}")
		d := insert(project, "import-backfill", observed, stamp.Add(-time.Hour), domain.ResourceProject, "{}")
		foreign := insert("timeline-other", "import-foreign", "foreign.only", stamp, domain.ResourceProject, "{}")
		private := insert(project, "private-request", "private.only", stamp, domain.ResourceCoordinationRequest, `{"resource":{"owner_type":"agent","owner_id":"elsewhere"}}`)
		insert(project, "shared-request", "recipient.only", stamp, domain.ResourceCoordinationRequest, `{"resource":{"recipient":{"type":"agent","id":"reader"}}}`)
		labels := []string{"private.only", observed, "recipient.only", "task.created"}
		for _, tc := range []struct {
			after int64
			want  []int64
			next  int64
		}{{0, []int64{c, b}, b}, {b, []int64{a, d}, 0}} {
			params := "event_type=" + observed + "&q=IMPORT&limit=2&include_types=true"
			if tc.after != 0 {
				params += "&cursor=" + strconv.FormatInt(tc.after, 10)
			}
			page := getPage(params)
			var cursors []int64
			for _, item := range page.Items {
				cursors = append(cursors, item.Cursor)
			}
			if !slices.Equal(cursors, tc.want) || page.NextCursor != tc.next || !slices.Equal(page.EventTypes, labels) {
				t.Fatalf("%s: cursors=%v next=%d types=%v", params, cursors, page.NextCursor, page.EventTypes)
			}
		}
		if page := getPage("event_type=PROJECT.OBSERVED&include_types=true"); len(page.Items) != 0 || !slices.Equal(page.EventTypes, labels) {
			t.Fatalf("exact type filter and independent labels: %+v", page)
		}
		if page := getPage("event_type=task.created&q=import&include_types=false"); len(page.Items) != 0 || page.EventTypes != nil {
			t.Fatalf("combined type and text filters: %+v", page)
		}
		reader := app.Actor{ID: "reader", Capabilities: map[string]struct{}{"event:read": {}}}
		for _, tc := range []struct {
			coordination bool
			labels       []string
		}{{false, []string{observed, "task.created"}}, {true, []string{observed, "recipient.only", "task.created"}}} {
			if tc.coordination {
				reader.Capabilities["coordination:read"] = struct{}{}
			}
			page, err := service.ListEvents(ctx, reader, project, app.EventQuery{Descending: true, EventType: "private.only", IncludeTypes: true})
			if err != nil || len(page.Items) != 0 || !slices.Equal(page.EventTypes, tc.labels) {
				t.Fatalf("reader labels %+v: %+v err=%v", tc, page, err)
			}
			_, err = service.ListEvents(ctx, reader, project, app.EventQuery{Descending: true, Cursor: private})
			if err == nil {
				t.Fatal("accepted private pivot")
			}
		}
		for _, query := range []string{"order=unknown", "order=desc&cursor=oops", "order=desc&cursor=0", "order=desc&limit=-1", "order=desc&q=%00", "event_type=%00", "include_types=yes", fmt.Sprintf("order=desc&cursor=%d", foreign)} {
			response := api(http.MethodGet, "/api/v1/events?project_id="+project+"&"+query, nil, nil)
			if response.StatusCode != http.StatusBadRequest {
				t.Fatalf("%s status %d", query, response.StatusCode)
			}
			_ = response.Body.Close()
		}
	})

	t.Run("web handlers traverse success and validation branches", func(t *testing.T) {
		for _, path := range []string{
			"/api/v1/projects",
			"/api/v1/brief?project_id=" + projectID,
			"/api/v1/events?project_id=" + projectID + "&cursor=bad&limit=bad",
		} {
			response := api(http.MethodGet, path, nil, nil)
			if response.StatusCode != http.StatusOK {
				t.Fatalf("%s status=%d body=%s", path, response.StatusCode, readBody(response))
			}
			_ = response.Body.Close()
		}
		invalidBrief := api(http.MethodGet, "/api/v1/brief?project_id="+projectID+"&after=bad", nil, nil)
		expectHTTPProblem(t, invalidBrief, http.StatusBadRequest, "invalid_cursor")
		sessionResponse := api(http.MethodGet, "/api/v1/auth/session", nil, nil)
		if sessionResponse.StatusCode != http.StatusOK {
			t.Fatalf("session status=%d body=%s", sessionResponse.StatusCode, readBody(sessionResponse))
		}
		_ = sessionResponse.Body.Close()
		overview := api(http.MethodGet, "/api/v1/overview?project_id="+projectID, nil, nil)
		if overview.StatusCode != http.StatusOK {
			t.Fatalf("overview status=%d body=%s", overview.StatusCode, readBody(overview))
		}
		_ = overview.Body.Close()
		missingProject := api(http.MethodGet, "/api/v1/tasks", nil, nil)
		expectHTTPProblem(t, missingProject, http.StatusBadRequest, "project_required")
		task := api(http.MethodGet, "/api/v1/tasks/task-http?project_id="+projectID, nil, nil)
		if task.StatusCode != http.StatusOK || task.Header.Get("ETag") != "1" {
			t.Fatalf("task status=%d etag=%q body=%s", task.StatusCode, task.Header.Get("ETag"), readBody(task))
		}
		_ = task.Body.Close()

		briefResponse := api(http.MethodGet, "/api/v1/brief?project_id="+projectID, nil, nil)
		var briefDocument map[string]any
		if err := json.NewDecoder(briefResponse.Body).Decode(&briefDocument); err != nil {
			t.Fatal(err)
		}
		_ = briefResponse.Body.Close()
		through := int64(briefDocument["through_cursor"].(float64))
		acknowledgeBody := fmt.Sprintf(`{"expected_cursor":0,"through_cursor":%d}`, through)
		acknowledged := api(http.MethodPost, "/api/v1/brief/acknowledge?project_id="+projectID,
			strings.NewReader(acknowledgeBody), mutationHeaders("brief-ack", 0))
		if acknowledged.StatusCode != http.StatusOK {
			t.Fatalf("brief acknowledge status=%d body=%s", acknowledged.StatusCode, readBody(acknowledged))
		}
		_ = acknowledged.Body.Close()
		replayed := api(http.MethodPost, "/api/v1/brief/acknowledge?project_id="+projectID,
			strings.NewReader(acknowledgeBody), mutationHeaders("brief-ack", 0))
		if replayed.StatusCode != http.StatusOK || replayed.Header.Get("Idempotency-Replayed") != "true" {
			t.Fatalf("brief replay status=%d header=%q body=%s", replayed.StatusCode, replayed.Header.Get("Idempotency-Replayed"), readBody(replayed))
		}
		_ = replayed.Body.Close()
		invalidAcknowledgement := api(http.MethodPost, "/api/v1/brief/acknowledge?project_id="+projectID,
			strings.NewReader(`not-json`), mutationHeaders("brief-invalid", 0))
		expectHTTPProblem(t, invalidAcknowledgement, http.StatusBadRequest, "validation_failed")

		chat := api(http.MethodPost, "/api/v1/chat/messages?project_id="+projectID,
			strings.NewReader(`{"body":"integration message"}`), mutationHeaders("chat-httpapi", 0))
		if chat.StatusCode != http.StatusCreated {
			t.Fatalf("chat status=%d body=%s", chat.StatusCode, readBody(chat))
		}
		_ = chat.Body.Close()
		chatConflict := api(http.MethodPost, "/api/v1/chat/messages?project_id="+projectID,
			strings.NewReader(`{"body":"integration message"}`), mutationHeaders("chat-httpapi", 0))
		expectHTTPProblem(t, chatConflict, http.StatusConflict, "idempotency_conflict")
		emptyChat := api(http.MethodPost, "/api/v1/chat/messages?project_id="+projectID,
			strings.NewReader(`{"body":" "}`), mutationHeaders("chat-empty", 0))
		expectHTTPProblem(t, emptyChat, http.StatusBadRequest, "validation_failed")

		transition := api(http.MethodPost, "/api/v1/tasks/task-http/transition?project_id="+projectID,
			strings.NewReader(`{"status":"working","reason":"test"}`), mutationHeaders("task-working", 1))
		if transition.StatusCode != http.StatusOK {
			t.Fatalf("transition status=%d body=%s", transition.StatusCode, readBody(transition))
		}
		_ = transition.Body.Close()
		missingVersion := api(http.MethodPost, "/api/v1/tasks/task-http/transition?project_id="+projectID,
			strings.NewReader(`{"status":"review"}`), mutationHeaders("missing-version", 0))
		expectHTTPProblem(t, missingVersion, http.StatusPreconditionRequired, "version_required")
		badTransition := api(http.MethodPost, "/api/v1/tasks/task-http/transition?project_id="+projectID,
			strings.NewReader(`not-json`), mutationHeaders("task-invalid", 2))
		expectHTTPProblem(t, badTransition, http.StatusBadRequest, "validation_failed")
		badRunAction := api(http.MethodPost, "/api/v1/runs/run-http/actions?project_id="+projectID,
			strings.NewReader(`not-json`), mutationHeaders("run-invalid", 1))
		expectHTTPProblem(t, badRunAction, http.StatusBadRequest, "validation_failed")

		attention := api(http.MethodPost, "/api/v1/attention/attention-http/acknowledge?project_id="+projectID,
			nil, mutationHeaders("attention-ack", 1))
		if attention.StatusCode != http.StatusOK {
			t.Fatalf("attention status=%d body=%s", attention.StatusCode, readBody(attention))
		}
		_ = attention.Body.Close()
		attentionReplay := api(http.MethodPost, "/api/v1/attention/attention-http/acknowledge?project_id="+projectID,
			nil, mutationHeaders("attention-ack", 1))
		if attentionReplay.StatusCode != http.StatusOK || attentionReplay.Header.Get("Idempotency-Replayed") != "true" {
			t.Fatalf("attention replay status=%d replay=%q body=%s", attentionReplay.StatusCode, attentionReplay.Header.Get("Idempotency-Replayed"), readBody(attentionReplay))
		}
		_ = attentionReplay.Body.Close()
		resolve := api(http.MethodPost, "/api/v1/attention/attention-http/resolve?project_id="+projectID,
			nil, mutationHeaders("attention-resolve", 2))
		if resolve.StatusCode != http.StatusOK {
			t.Fatalf("resolve status=%d body=%s", resolve.StatusCode, readBody(resolve))
		}
		_ = resolve.Body.Close()

		review := api(http.MethodPost, "/api/v1/claims/claim-http/review?project_id="+projectID,
			strings.NewReader(`{"decision":"rejected","note":"test"}`), mutationHeaders("claim-review", 1))
		if review.StatusCode != http.StatusOK {
			t.Fatalf("claim review status=%d body=%s", review.StatusCode, readBody(review))
		}
		_ = review.Body.Close()
		badReview := api(http.MethodPost, "/api/v1/claims/claim-http/review?project_id="+projectID,
			strings.NewReader(`not-json`), mutationHeaders("claim-invalid", 2))
		expectHTTPProblem(t, badReview, http.StatusBadRequest, "validation_failed")

		approval := api(http.MethodPost, "/api/v1/approvals?project_id="+projectID,
			strings.NewReader(`{"run_id":"run-http","action":"cancel","expected_target_version":1,"expires_in_seconds":600}`),
			mutationHeaders("approval-request", 0))
		if approval.StatusCode != http.StatusCreated {
			t.Fatalf("approval status=%d body=%s", approval.StatusCode, readBody(approval))
		}
		var approvalDocument map[string]any
		if err := json.NewDecoder(approval.Body).Decode(&approvalDocument); err != nil {
			t.Fatal(err)
		}
		_ = approval.Body.Close()
		approvalID := approvalDocument["id"].(string)
		decision := api(http.MethodPost, "/api/v1/approvals/"+approvalID+"/decision?project_id="+projectID,
			strings.NewReader(`{"decision":"rejected","note":"test"}`), mutationHeaders("approval-decision", 1))
		if decision.StatusCode != http.StatusOK {
			t.Fatalf("approval decision status=%d body=%s", decision.StatusCode, readBody(decision))
		}
		_ = decision.Body.Close()
		badDecision := api(http.MethodPost, "/api/v1/approvals/"+approvalID+"/decision?project_id="+projectID,
			strings.NewReader(`not-json`), mutationHeaders("approval-decision-invalid", 2))
		expectHTTPProblem(t, badDecision, http.StatusBadRequest, "validation_failed")

		badApproval := api(http.MethodPost, "/api/v1/approvals?project_id="+projectID,
			strings.NewReader(`not-json`), mutationHeaders("approval-invalid", 0))
		expectHTTPProblem(t, badApproval, http.StatusBadRequest, "validation_failed")
		badArtifact := api(http.MethodPost, "/api/v1/artifacts?project_id="+projectID,
			strings.NewReader("content"), mutationHeaders("artifact-bad", 0))
		expectHTTPProblem(t, badArtifact, http.StatusBadRequest, "validation_failed")
		artifactHeaders := mutationHeaders("artifact-good", 0)
		artifactHeaders["Content-Type"] = "text/plain; charset=utf-8"
		artifactHeaders["X-Artifact-Name"] = "evidence.txt"
		uploaded := api(http.MethodPost, "/api/v1/artifacts?project_id="+projectID,
			strings.NewReader("immutable evidence"), artifactHeaders)
		if uploaded.StatusCode != http.StatusCreated {
			t.Fatalf("artifact upload status=%d body=%s", uploaded.StatusCode, readBody(uploaded))
		}
		var artifactDocument map[string]any
		if err := json.NewDecoder(uploaded.Body).Decode(&artifactDocument); err != nil {
			t.Fatal(err)
		}
		_ = uploaded.Body.Close()
		artifactID := artifactDocument["id"].(string)
		downloaded := api(http.MethodGet, "/api/v1/artifacts/"+artifactID+"/content?project_id="+projectID, nil, nil)
		if downloaded.StatusCode != http.StatusOK || downloaded.Header.Get("Content-Disposition") == "" ||
			readBody(downloaded) != "immutable evidence" {
			t.Fatalf("artifact download status=%d headers=%v", downloaded.StatusCode, downloaded.Header)
		}
		missingArtifact := api(http.MethodGet, "/api/v1/artifacts/missing/content?project_id="+projectID, nil, nil)
		expectHTTPProblem(t, missingArtifact, http.StatusNotFound, "not_found")
		brokenArtifact, err := service.Create(ctx, setupActor, domain.ResourceArtifact, projectID, "broken-artifact",
			domain.Artifact{
				Base: domain.Base{ID: "artifact-broken"}, Name: "broken.txt", MediaType: "text/plain",
				Digest: "sha256:" + strings.Repeat("0", 64), URI: "artifact://missing",
			}, "test")
		if err != nil || len(brokenArtifact.Resource) == 0 {
			t.Fatal(err)
		}
		verificationFailure := api(http.MethodGet, "/api/v1/artifacts/artifact-broken/content?project_id="+projectID, nil, nil)
		expectHTTPProblem(t, verificationFailure, http.StatusConflict, "artifact_verification_failed")
		invalidNameHeaders := mutationHeaders("artifact-name", 0)
		invalidNameHeaders["Content-Type"] = "text/plain"
		invalidNameHeaders["X-Artifact-Name"] = "../escape"
		invalidName := api(http.MethodPost, "/api/v1/artifacts?project_id="+projectID,
			strings.NewReader("content"), invalidNameHeaders)
		expectHTTPProblem(t, invalidName, http.StatusBadRequest, "validation_failed")
		oversizeHeaders := mutationHeaders("artifact-oversize", 0)
		oversizeHeaders["Content-Type"] = "text/plain"
		oversizeHeaders["X-Artifact-Name"] = "large.txt"
		oversize := api(http.MethodPost, "/api/v1/artifacts?project_id="+projectID,
			strings.NewReader(strings.Repeat("x", (1<<20)+1)), oversizeHeaders)
		expectHTTPProblem(t, oversize, http.StatusBadRequest, "validation_failed")

		health := api(http.MethodGet, "/api/v1/health/components?project_id="+projectID, nil, nil)
		if health.StatusCode != http.StatusOK {
			t.Fatalf("component health status=%d body=%s", health.StatusCode, readBody(health))
		}
		_ = health.Body.Close()

		stream := api(http.MethodGet, "/api/v1/stream?project_id="+projectID+"&after=bad", nil, nil)
		expectHTTPProblem(t, stream, http.StatusBadRequest, "invalid_cursor")
		noUpgrade := api(http.MethodGet, "/api/v1/stream?project_id="+projectID, nil, nil)
		if noUpgrade.StatusCode == http.StatusInternalServerError {
			t.Fatalf("websocket negotiation leaked server error: %s", readBody(noUpgrade))
		}
		_ = noUpgrade.Body.Close()
		websocketContext, cancelWebsocket := context.WithTimeout(ctx, 5*time.Second)
		defer cancelWebsocket()
		streamURL := "ws" + strings.TrimPrefix(public.URL, "http") +
			"/api/v1/stream?project_id=" + projectID
		connection, response, err := websocket.Dial(websocketContext, streamURL, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Cookie": {sessionCookie.String()},
				"Origin": {origin},
			},
		})
		if err != nil {
			if response != nil {
				t.Fatalf("websocket dial status=%d body=%s err=%v", response.StatusCode, readBody(response), err)
			}
			t.Fatal(err)
		}
		_, eventMessage, err := connection.Read(websocketContext)
		if err != nil || len(eventMessage) == 0 {
			t.Fatalf("websocket replay=%q err=%v", eventMessage, err)
		}
		connection.CloseNow()

		loginRedirect := api(http.MethodGet, "/api/v1/auth/login", nil, nil)
		if loginRedirect.StatusCode != http.StatusInternalServerError {
			t.Fatalf("unconfigured OIDC login status=%d", loginRedirect.StatusCode)
		}
		_ = loginRedirect.Body.Close()
		callback := api(http.MethodGet, "/api/v1/auth/callback?state=x&code=y", nil, nil)
		if callback.StatusCode != http.StatusInternalServerError {
			t.Fatalf("unconfigured OIDC callback status=%d", callback.StatusCode)
		}
		_ = callback.Body.Close()
		wrongLogin := rawRequest(t, http.MethodPost, public.URL+"/api/v1/auth/dev-login",
			strings.NewReader(`{"username":"operator","password":"wrong password"}`),
			map[string]string{"Content-Type": "application/json"}, nil)
		expectHTTPProblem(t, wrongLogin, http.StatusUnauthorized, "authentication_required")
		invalidLogin := rawRequest(t, http.MethodPost, public.URL+"/api/v1/auth/dev-login",
			strings.NewReader(`not-json`), map[string]string{"Content-Type": "application/json"}, nil)
		expectHTTPProblem(t, invalidLogin, http.StatusBadRequest, "validation_failed")
	})

	t.Run("degraded and authorization boundaries remain explicit", func(t *testing.T) {
		degraded := httptest.NewServer(New(
			service, authManager, realtime.NewHub(), nil, nil, 1<<20, 1<<20,
			origin, []string{origin}, nil, true,
		).Handler())
		defer degraded.Close()
		degradedAPI := func(method, path string, body io.Reader, headers map[string]string) *http.Response {
			return rawRequest(t, method, degraded.URL+path, body, headers, sessionCookie)
		}
		health := degradedAPI(http.MethodGet, "/api/v1/health/components?project_id="+projectID, nil, nil)
		if health.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("degraded health status=%d body=%s", health.StatusCode, readBody(health))
		}
		_ = health.Body.Close()
		unavailableUpload := degradedAPI(http.MethodPost, "/api/v1/artifacts?project_id="+projectID,
			strings.NewReader("content"), mutationHeaders("unavailable-upload", 0))
		expectHTTPProblem(t, unavailableUpload, http.StatusServiceUnavailable, "artifact_store_unavailable")
		unavailableDownload := degradedAPI(http.MethodGet, "/api/v1/artifacts/missing/content?project_id="+projectID, nil, nil)
		expectHTTPProblem(t, unavailableDownload, http.StatusServiceUnavailable, "artifact_store_unavailable")

		productionMode := httptest.NewServer(New(
			service, authManager, realtime.NewHub(), nil, store, 1<<20, 1<<20,
			"https://agentroom.test", []string{origin}, nil, false,
		).Handler())
		defer productionMode.Close()
		notFound := rawRequest(t, http.MethodPost, productionMode.URL+"/api/v1/auth/dev-login",
			strings.NewReader(`{}`), mutationHeaders("prod-dev-login", 0), sessionCookie)
		if notFound.StatusCode != http.StatusNotFound {
			t.Fatalf("production dev-login status=%d body=%s", notFound.StatusCode, readBody(notFound))
		}
		_ = notFound.Body.Close()

		if _, err := repository.Pool().Exec(ctx, `
			INSERT INTO user_accounts(id,username,display_name,capabilities)
			VALUES('unscoped-user','unscoped','Unscoped',ARRAY['resource:read']::text[])`); err != nil {
			t.Fatal(err)
		}
		unscopedSession, unscopedToken, err := authManager.CreateSession(ctx, auth.User{
			ID: "unscoped-user", Username: "unscoped", DisplayName: "Unscoped",
			Capabilities: []string{"resource:read"},
		}, "")
		if err != nil || unscopedSession.CSRFToken == "" {
			t.Fatal(err)
		}
		unscopedCookie := &http.Cookie{Name: auth.DevCookieName, Value: unscopedToken}
		denied := rawRequest(t, http.MethodGet, public.URL+"/api/v1/tasks?project_id="+projectID, nil, nil, unscopedCookie)
		expectHTTPProblem(t, denied, http.StatusForbidden, "capability_denied")

		badCursor := api(http.MethodGet, "/api/v1/tasks?project_id="+projectID+"&cursor=not-a-cursor", nil, nil)
		expectHTTPProblem(t, badCursor, http.StatusInternalServerError, "internal_error")
	})

	t.Run("OIDC browser handlers complete state-bound login", func(t *testing.T) {
		signingKey, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		signer, err := jose.NewSigner(
			jose.SigningKey{
				Algorithm: jose.RS256,
				Key: jose.JSONWebKey{
					Key: signingKey, KeyID: "httpapi-oidc", Algorithm: string(jose.RS256), Use: "sig",
				},
			},
			(&jose.SignerOptions{}).WithType("JWT"),
		)
		if err != nil {
			t.Fatal(err)
		}
		var issuer, nonce string
		provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/.well-known/openid-configuration":
				writeJSON(w, http.StatusOK, map[string]any{
					"issuer": issuer, "authorization_endpoint": issuer + "/authorize",
					"token_endpoint": issuer + "/token", "jwks_uri": issuer + "/keys",
					"id_token_signing_alg_values_supported": []string{"RS256"},
				})
			case "/keys":
				writeJSON(w, http.StatusOK, jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{
					Key: &signingKey.PublicKey, KeyID: "httpapi-oidc", Algorithm: string(jose.RS256), Use: "sig",
				}}})
			case "/token":
				idToken, signErr := jwt.Signed(signer).
					Claims(jwt.Claims{
						Issuer: issuer, Subject: "httpapi-oidc-user",
						Audience: jwt.Audience{"httpapi-client"},
						Expiry:   jwt.NewNumericDate(time.Now().Add(time.Hour)),
					}).
					Claims(map[string]any{
						"nonce": nonce, "email": "httpapi-oidc@agentroom.test", "name": "HTTP OIDC",
					}).
					Serialize()
				if signErr != nil {
					http.Error(w, "signing failed", http.StatusInternalServerError)
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"access_token": "token", "token_type": "Bearer", "expires_in": 3600, "id_token": idToken,
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer provider.Close()
		issuer = provider.URL
		oidcManager, err := auth.New(
			ctx, repository.Pool(), []byte("httpapi OIDC handler session secret"),
			false, origin, issuer, "httpapi-client", "secret",
			origin+"/api/v1/auth/callback",
		)
		if err != nil {
			t.Fatal(err)
		}
		oidcServer := httptest.NewServer(New(
			service, oidcManager, realtime.NewHub(), nil, store, 1<<20, 1<<20,
			origin, []string{origin}, nil, true,
		).Handler())
		defer oidcServer.Close()
		noRedirect := &http.Client{CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		}}
		loginRequest, err := http.NewRequestWithContext(ctx, http.MethodGet,
			oidcServer.URL+"/api/v1/auth/login", nil)
		if err != nil {
			t.Fatal(err)
		}
		loginResponse, err := noRedirect.Do(loginRequest)
		if err != nil {
			t.Fatal(err)
		}
		defer loginResponse.Body.Close()
		if loginResponse.StatusCode != http.StatusFound {
			t.Fatalf("OIDC login status=%d body=%s", loginResponse.StatusCode, readBody(loginResponse))
		}
		authorizationURL, err := loginResponse.Location()
		if err != nil {
			t.Fatal(err)
		}
		state := authorizationURL.Query().Get("state")
		nonce = authorizationURL.Query().Get("nonce")
		var browserCookie *http.Cookie
		for _, cookie := range loginResponse.Cookies() {
			if cookie.Name == auth.DevOIDCCookieName {
				browserCookie = cookie
			}
		}
		if state == "" || nonce == "" || browserCookie == nil {
			t.Fatalf("OIDC redirect=%s cookies=%v", authorizationURL, loginResponse.Cookies())
		}
		callbackRequest, err := http.NewRequestWithContext(ctx, http.MethodGet,
			oidcServer.URL+"/api/v1/auth/callback?state="+state+"&code=valid", nil)
		if err != nil {
			t.Fatal(err)
		}
		callbackRequest.AddCookie(browserCookie)
		callbackResponse, err := noRedirect.Do(callbackRequest)
		if err != nil {
			t.Fatal(err)
		}
		defer callbackResponse.Body.Close()
		if callbackResponse.StatusCode != http.StatusSeeOther ||
			callbackResponse.Header.Get("Location") != "/" {
			t.Fatalf("OIDC callback status=%d location=%q body=%s", callbackResponse.StatusCode, callbackResponse.Header.Get("Location"), readBody(callbackResponse))
		}
		foundSession := false
		for _, cookie := range callbackResponse.Cookies() {
			if cookie.Name == auth.DevCookieName && cookie.Value != "" {
				foundSession = true
			}
		}
		if !foundSession {
			t.Fatal("OIDC callback omitted session cookie")
		}
	})

	allCapabilities := []string{
		"resource:read", "resource:write", "event:ingest", "task:read", "task:write", "task:claim", "task:review",
		"attention:read", "attention:write", "run:read", "situation:read", "evidence:read",
		"evidence:write", "artifact:read", "approval:read", "approval:request",
	}
	serviceToken, err := auth.CreateServiceToken(
		ctx, repository.Pool(), "httpapi-service", "HTTP API service", "agent:mcp",
		[]string{projectID}, allCapabilities, nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	serviceHeaders := map[string]string{"Authorization": "Bearer " + serviceToken}
	restrictedToken, err := auth.CreateServiceToken(
		ctx, repository.Pool(), "httpapi-restricted", "Restricted service", "agent:restricted",
		[]string{projectID}, []string{"event:ingest"}, nil,
	)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("adapter ingest and MCP tools retain service identity", func(t *testing.T) {
		missingProject := rawRequest(t, http.MethodPost, adapter.URL+"/api/v1/ingest",
			strings.NewReader(`{"events":[]}`), map[string]string{"Authorization": "Bearer " + serviceToken, "Content-Type": "application/json"}, nil)
		expectHTTPProblem(t, missingProject, http.StatusBadRequest, "project_required")
		badToken := rawRequest(t, http.MethodPost, adapter.URL+"/api/v1/ingest?project_id="+projectID,
			strings.NewReader(`{"events":[]}`), map[string]string{"Authorization": "Bearer invalid", "Content-Type": "application/json"}, nil)
		expectHTTPProblem(t, badToken, http.StatusUnauthorized, "authentication_required")
		mismatch := rawRequest(t, http.MethodPost, adapter.URL+"/api/v1/ingest?project_id="+projectID,
			strings.NewReader(`{"events":[{"project_id":"other"}]}`),
			map[string]string{"Authorization": "Bearer " + serviceToken, "Content-Type": "application/json"}, nil)
		expectHTTPProblem(t, mismatch, http.StatusBadRequest, "project_mismatch")
		accepted := rawRequest(t, http.MethodPost, adapter.URL+"/api/v1/ingest?project_id="+projectID,
			strings.NewReader(`{"events":[]}`),
			map[string]string{"Authorization": "Bearer " + serviceToken, "Content-Type": "application/json"}, nil)
		if accepted.StatusCode != http.StatusAccepted {
			t.Fatalf("ingest status=%d body=%s", accepted.StatusCode, readBody(accepted))
		}
		_ = accepted.Body.Close()

		for index, call := range []struct {
			name string
			args string
		}{
			{"list_projects", `{}`},
			{"list_tasks", `{"limit":10}`},
			{"list_agents", `{"limit":10}`},
			{"list_attention", `{"limit":10}`},
			{"list_runs", `{"limit":10}`},
			{"list_situations", `{"limit":10}`},
			{"list_evidence", `{"limit":10}`},
			{"list_artifacts", `{"limit":10}`},
			{"list_approvals", `{"limit":10}`},
			{"get_project_overview", `{}`},
			{"get_return_brief", `{}`},
			{"list_timeline", `{"limit":10,"include_types":true}`},
			{"create_task", `{"title":"MCP gate task","description":"Close DoS protection gate","priority":"high","status":"ready","idempotency_key":"mcp-create-task"}`},
			{"send_chat_message", `{"body":"MCP integration","idempotency_key":"mcp-chat"}`},
			{"transition_task", `{"task_id":"task-mcp","status":"working","expected_version":1,"idempotency_key":"mcp-transition"}`},
			{"request_attention", `{"kind":"review","severity":"high","title":"MCP attention","idempotency_key":"mcp-attention"}`},
			{"request_approval", `{"resource_type":"project","resource_id":"` + projectID + `","action":"launch_wave","reason":"Ready to launch Wave 3","expected_target_version":1,"expires_in_seconds":3600,"idempotency_key":"mcp-approval"}`},
			{"post_evidence", `{"task_id":"task-mcp","kind":"test","summary":"MCP evidence","source_system":"integration","idempotency_key":"mcp-evidence"}`},
			{"claim_task", `{"task_id":"task-mcp","expected_version":2,"idempotency_key":"mcp-claim"}`},
			{"request_review", `{"task_id":"task-mcp","expected_version":3,"reason":"ready","idempotency_key":"mcp-review"}`},
		} {
			response := mcpCall(t, adapter.URL+"/api/v1/mcp?project_id="+projectID, serviceHeaders, index+1, call.name, call.args)
			if response.StatusCode != http.StatusOK {
				t.Fatalf("MCP %s status=%d body=%s", call.name, response.StatusCode, readBody(response))
			}
			body := readBody(response)
			if !strings.Contains(body, `"result"`) {
				t.Fatalf("MCP %s response=%s", call.name, body)
			}
		}
		for index, name := range []string{
			"list_tasks", "list_agents", "list_attention", "list_runs", "list_situations",
			"list_evidence", "list_artifacts", "list_approvals",
			"get_project_overview", "get_return_brief", "list_timeline",
			"create_task", "request_attention", "request_approval", "post_evidence", "claim_task", "request_review",
		} {
			response := mcpCall(
				t, adapter.URL+"/api/v1/mcp?project_id="+projectID,
				map[string]string{"Authorization": "Bearer " + restrictedToken},
				100+index, name, `{}`,
			)
			if response.StatusCode != http.StatusOK {
				t.Fatalf("restricted MCP %s status=%d body=%s", name, response.StatusCode, readBody(response))
			}
			if body := readBody(response); !strings.Contains(body, `"isError":true`) {
				t.Fatalf("restricted MCP %s unexpectedly succeeded: %s", name, body)
			}
		}
	})

	t.Run("multi-project MCP discovers authorized projects and enforces per-call allowlist", func(t *testing.T) {
		const projectA = "mcp-multi-a"
		const projectB = "mcp-multi-b"
		const projectDenied = "mcp-multi-denied"
		for _, item := range []struct{ id, name string }{
			{projectA, "Multi Project A"},
			{projectB, "Multi Project B"},
			{projectDenied, "Denied Project"},
		} {
			if _, err := repository.EnsureProject(ctx, item.id, item.name); err != nil {
				t.Fatal(err)
			}
			if _, err := service.Create(ctx, setupActor, domain.ResourceTask, item.id, "activity-seed-"+item.id, domain.Task{
				Base: domain.Base{ID: "activity-task"}, Title: item.name + " activity", Status: "ready", Priority: "normal", Dependencies: []string{},
			}, "test"); err != nil {
				t.Fatal(err)
			}
		}
		multiToken, err := auth.CreateServiceToken(
			ctx, repository.Pool(), "httpapi-multi-mcp", "Multi-project MCP agent", "agent:multi",
			[]string{projectA, projectB},
			[]string{"task:read", "task:write", "overview:read", "approval:read", "approval:request", "event:read"},
			nil,
		)
		if err != nil {
			t.Fatal(err)
		}
		headers := map[string]string{"Authorization": "Bearer " + multiToken}
		mcpURL := adapter.URL + "/api/v1/mcp"

		initialize := rawRequest(t, http.MethodPost, mcpURL, strings.NewReader(
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"integration","version":"1"}}}`,
		), map[string]string{"Authorization": headers["Authorization"], "Content-Type": "application/json", "Accept": "application/json, text/event-stream"}, nil)
		initBody := readBody(initialize)
		instructionsJSON, err := json.Marshal(mcpServerInstructions)
		if err != nil {
			t.Fatal(err)
		}
		if initialize.StatusCode != http.StatusOK || !strings.Contains(initBody, `"instructions":`+string(instructionsJSON)) ||
			!strings.Contains(initBody, "send_chat_message") || !strings.Contains(initBody, "wave_id") {
			t.Fatalf("MCP initialize status=%d missing narration instructions: %s", initialize.StatusCode, initBody)
		}

		for _, target := range []string{projectA, projectB} {
			other := projectA
			if target == projectA {
				other = projectB
			}
			response := mcpCall(t, mcpURL, headers, 620, "list_portfolio_activity", `{"project_id":"`+target+`"}`)
			body := readBody(response)
			if response.StatusCode != http.StatusOK || strings.Contains(body, `"isError":true`) ||
				!strings.Contains(body, `"project_id":"`+target+`"`) || strings.Contains(body, other) || strings.Contains(body, projectDenied) {
				t.Fatalf("scoped MCP activity for %s status=%d body=%s", target, response.StatusCode, body)
			}
		}
		allActivity := mcpCall(t, mcpURL, headers, 621, "list_portfolio_activity", `{}`)
		if body := readBody(allActivity); allActivity.StatusCode != http.StatusOK || strings.Contains(body, `"isError":true`) ||
			!strings.Contains(body, projectA) || !strings.Contains(body, projectB) || strings.Contains(body, projectDenied) {
			t.Fatalf("unfiltered MCP activity status=%d body=%s", allActivity.StatusCode, body)
		}
		deniedActivity := mcpCall(t, mcpURL, headers, 622, "list_portfolio_activity", `{"project_id":"`+projectDenied+`"}`)
		if body := readBody(deniedActivity); deniedActivity.StatusCode != http.StatusOK || !strings.Contains(body, `"isError":true`) || !strings.Contains(body, "operation denied") {
			t.Fatalf("expected unauthorized activity denial: %s", body)
		}

		// A human with multiple memberships sees only the requested project.
		if _, err := repository.Pool().Exec(ctx, `INSERT INTO user_accounts(id,username,display_name,capabilities) VALUES('activity-reader','activity-reader','Activity reader','{}')`); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{projectA, projectB} {
			if _, err := repository.Pool().Exec(ctx, `INSERT INTO project_memberships(project_id,user_id,capabilities) VALUES($1,'activity-reader',ARRAY['event:read']::text[])`, id); err != nil {
				t.Fatal(err)
			}
		}
		_, token, err := authManager.CreateSession(ctx, auth.User{ID: "activity-reader"}, "")
		if err != nil {
			t.Fatal(err)
		}
		cookie := &http.Cookie{Name: auth.DevCookieName, Value: token}
		activityURL := public.URL + "/api/v1/portfolio/activity"
		scopedActivity := rawRequest(t, http.MethodGet, activityURL+"?project_id="+projectA, nil, nil, cookie)
		if scopedActivity.StatusCode != http.StatusOK {
			t.Fatalf("scoped HTTP activity status=%d body=%s", scopedActivity.StatusCode, readBody(scopedActivity))
		}
		var page app.PortfolioActivityPage
		if err := json.NewDecoder(scopedActivity.Body).Decode(&page); err != nil {
			t.Fatal(err)
		}
		_ = scopedActivity.Body.Close()
		if len(page.Items) == 0 {
			t.Fatal("expected activity for authorized project")
		}
		for _, item := range page.Items {
			if item.ProjectID != projectA {
				t.Fatalf("unexpected project in scoped HTTP activity: %s", item.ProjectID)
			}
		}
		expectHTTPProblem(t, rawRequest(t, http.MethodGet, activityURL+"?project_id="+projectDenied, nil, nil, cookie), http.StatusForbidden, "capability_denied")
		expectHTTPProblem(t, api(http.MethodGet, "/api/v1/portfolio/activity?project_id=missing-activity-project", nil, nil), http.StatusForbidden, "capability_denied")

		overviewsURL := public.URL + "/api/v1/portfolio/overviews"
		expectHTTPProblem(t, rawRequest(t, http.MethodGet, overviewsURL, nil, nil, nil), http.StatusUnauthorized, "authentication_required")
		expectHTTPProblem(t, rawRequest(t, http.MethodGet, overviewsURL, nil, headers, nil), http.StatusForbidden, "service_token_scope")
		expectHTTPProblem(t, rawRequest(t, http.MethodGet, overviewsURL+"?project_id="+projectA, nil, nil, cookie), http.StatusBadRequest, "validation_failed")
		overviewsResp := api(http.MethodGet, "/api/v1/portfolio/overviews", nil, nil)
		if overviewsResp.StatusCode != http.StatusOK {
			t.Fatalf("portfolio overviews status=%d body=%s", overviewsResp.StatusCode, readBody(overviewsResp))
		}
		var overviewsPage struct {
			Items map[string]struct {
				ProjectID   string           `json:"project_id"`
				Counts      map[string]int64 `json:"counts"`
				EventCursor int64            `json:"event_cursor"`
			} `json:"items"`
		}
		if err := json.NewDecoder(overviewsResp.Body).Decode(&overviewsPage); err != nil {
			t.Fatal(err)
		}
		_ = overviewsResp.Body.Close()
		if overviewsPage.Items[projectA].ProjectID != projectA || overviewsPage.Items[projectB].ProjectID != projectB {
			t.Fatalf("expected authorized projects in batched overviews, got %+v", overviewsPage.Items)
		}
		limitedOverviewsResp := rawRequest(t, http.MethodGet, overviewsURL, nil, nil, cookie)
		if limitedOverviewsResp.StatusCode != http.StatusOK {
			t.Fatalf("limited portfolio overviews status=%d body=%s", limitedOverviewsResp.StatusCode, readBody(limitedOverviewsResp))
		}
		var limitedOverviewsPage struct {
			Items map[string]any `json:"items"`
		}
		if err := json.NewDecoder(limitedOverviewsResp.Body).Decode(&limitedOverviewsPage); err != nil {
			t.Fatal(err)
		}
		_ = limitedOverviewsResp.Body.Close()
		if limitedOverviewsPage.Items == nil || len(limitedOverviewsPage.Items) != 0 {
			t.Fatalf("expected empty overviews for event-only reader, got %+v", limitedOverviewsPage.Items)
		}

		if _, err := repository.Pool().Exec(ctx, `UPDATE project_memberships SET capabilities=ARRAY['overview:read'] WHERE project_id=$1 AND user_id='activity-reader'`, projectA); err != nil {
			t.Fatal(err)
		}
		mixed := rawRequest(t, http.MethodGet, overviewsURL, nil, nil, cookie)
		body := readBody(mixed)
		if mixed.StatusCode != http.StatusOK || json.Unmarshal([]byte(body), &limitedOverviewsPage) != nil ||
			len(limitedOverviewsPage.Items) != 1 || limitedOverviewsPage.Items[projectA] == nil {
			t.Fatalf("expected only the readable membership, got %d %s", mixed.StatusCode, body)
		}

		projectsResp := mcpCall(t, mcpURL, headers, 601, "list_projects", `{}`)
		if projectsResp.StatusCode != http.StatusOK {
			t.Fatalf("multi list_projects status=%d body=%s", projectsResp.StatusCode, readBody(projectsResp))
		}
		projectsBody := readBody(projectsResp)
		if !strings.Contains(projectsBody, projectA) || !strings.Contains(projectsBody, projectB) || strings.Contains(projectsBody, projectDenied) {
			t.Fatalf("unexpected list_projects body=%s", projectsBody)
		}

		missingProjResp := mcpCall(t, mcpURL, headers, 602, "list_tasks", `{}`)
		if missingProjResp.StatusCode != http.StatusOK {
			t.Fatalf("missing project_id status=%d body=%s", missingProjResp.StatusCode, readBody(missingProjResp))
		}
		if body := readBody(missingProjResp); !strings.Contains(body, `"isError":true`) {
			t.Fatalf("expected error when project_id omitted from both URL and tool args, got %s", body)
		}

		deniedResp := mcpCall(t, mcpURL, headers, 603, "list_tasks", `{"project_id":"`+projectDenied+`"}`)
		if deniedResp.StatusCode != http.StatusOK {
			t.Fatalf("denied project status=%d body=%s", deniedResp.StatusCode, readBody(deniedResp))
		}
		if body := readBody(deniedResp); !strings.Contains(body, `"isError":true`) {
			t.Fatalf("expected denial for unauthorized project_id, got %s", body)
		}

		createResp := mcpCall(t, mcpURL, headers, 604, "create_task", `{"project_id":"`+projectB+`","title":"Wave 3 gate","priority":"high","status":"ready","wave_id":"  M8/wave-3  ","gate":true,"idempotency_key":"multi-create-b"}`)
		if createResp.StatusCode != http.StatusOK {
			t.Fatalf("multi create_task status=%d body=%s", createResp.StatusCode, readBody(createResp))
		}
		if body := readBody(createResp); !strings.Contains(body, `"Wave 3 gate"`) || !strings.Contains(body, `"wave_id":"M8/wave-3"`) || !strings.Contains(body, `"gate":true`) || strings.Contains(body, `"isError":true`) {
			t.Fatalf("unexpected multi create_task body=%s", body)
		}

		invalidWaveResp := mcpCall(t, mcpURL, headers, 610, "create_task", `{"project_id":"`+projectB+`","title":"Invalid wave","wave_id":"bad wave","gate":true,"idempotency_key":"invalid-wave"}`)
		if invalidWaveResp.StatusCode != http.StatusOK {
			t.Fatalf("invalid wave response status=%d", invalidWaveResp.StatusCode)
		}
		if body := readBody(invalidWaveResp); !strings.Contains(body, `"isError":true`) || !strings.Contains(body, "wave_id") {
			t.Fatalf("invalid wave accepted: %s", body)
		}

		listBResp := mcpCall(t, mcpURL, headers, 605, "list_tasks", `{"project_id":"`+projectB+`"}`)
		if listBResp.StatusCode != http.StatusOK {
			t.Fatalf("multi list_tasks B status=%d body=%s", listBResp.StatusCode, readBody(listBResp))
		}
		if body := readBody(listBResp); !strings.Contains(body, `"Wave 3 gate"`) || !strings.Contains(body, `"wave_id":"M8/wave-3"`) || !strings.Contains(body, `"gate":true`) {
			t.Fatalf("expected task in projectB, got %s", body)
		}

		listAResp := mcpCall(t, mcpURL, headers, 606, "list_tasks", `{"project_id":"`+projectA+`"}`)
		if listAResp.StatusCode != http.StatusOK {
			t.Fatalf("multi list_tasks A status=%d body=%s", listAResp.StatusCode, readBody(listAResp))
		}
		if body := readBody(listAResp); strings.Contains(body, `"Wave 3 gate"`) {
			t.Fatalf("task leaked across projects into projectA: %s", body)
		}

		crossFromURLResp := mcpCall(t, mcpURL+"?project_id="+projectA, headers, 607, "list_tasks", `{"project_id":"`+projectDenied+`"}`)
		if crossFromURLResp.StatusCode != http.StatusOK {
			t.Fatalf("cross override status=%d body=%s", crossFromURLResp.StatusCode, readBody(crossFromURLResp))
		}
		if body := readBody(crossFromURLResp); !strings.Contains(body, `"isError":true`) {
			t.Fatalf("expected denial when overriding URL project_id with unauthorized project, got %s", body)
		}
		// Token without project:create cannot create a project.
		noCreateResp := mcpCall(t, mcpURL, headers, 608, "create_project", `{"name":"Blocked Project"}`)
		if noCreateResp.StatusCode != http.StatusOK || !strings.Contains(readBody(noCreateResp), `"isError":true`) {
			t.Fatalf("expected create_project denial without project:create")
		}
		// Token without agent:read/coordination:read/resource:read cannot list_participants.
		noPartResp := mcpCall(t, mcpURL, headers, 609, "list_participants", `{"project_id":"`+projectA+`"}`)
		if noPartResp.StatusCode != http.StatusOK || !strings.Contains(readBody(noPartResp), `"isError":true`) {
			t.Fatalf("expected list_participants denial without read capability")
		}
	})

	t.Run("fleet MCP token creates new project, discovers human participant, and honors per-repo disable", func(t *testing.T) {
		fleetCreated, err := auth.CreateFleetServiceTokenWithMetadata(
			ctx, repository.Pool(), "httpapi-fleet-mcp", "Fleet MCP agent", "agent:fleet-mcp",
			nil,
			[]string{"project:create", "agent:read", "task:read", "task:write", "task:claim", "task:transition", "task:review", "coordination:read", "coordination:create", "overview:read", "event:read"},
			nil,
		)
		if err != nil {
			t.Fatal(err)
		}
		headers := map[string]string{"Authorization": "Bearer " + fleetCreated.Token}
		mcpURL := adapter.URL + "/api/v1/mcp"

		// Create a brand-new project directly from MCP without manual DB setup or token rotation.
		badProjResp := readBody(mcpCall(t, mcpURL, headers, 700, "create_project", `{"name":""}`))
		if !strings.Contains(badProjResp, `"isError":true`) {
			t.Fatalf("expected error on empty project name, got %s", badProjResp)
		}
		badPartResp := readBody(mcpCall(t, mcpURL, headers, 707, "list_participants", `{}`))
		if !strings.Contains(badPartResp, `"isError":true`) {
			t.Fatalf("expected error on missing project_id in list_participants, got %s", badPartResp)
		}
		createProjResp := mcpCall(t, mcpURL, headers, 701, "create_project", `{"name":"Agent Choice Repo"}`)
		createProjBody := readBody(createProjResp)
		if createProjResp.StatusCode != http.StatusOK || strings.Contains(createProjBody, `"isError":true`) ||
			!strings.Contains(createProjBody, `"agent-choice-repo"`) || !strings.Contains(createProjBody, `"created":true`) {
			t.Fatalf("create_project status=%d body=%s", createProjResp.StatusCode, createProjBody)
		}

		// list_projects dynamically includes the newly created project.
		listProjResp := mcpCall(t, mcpURL, headers, 702, "list_projects", `{}`)
		listProjBody := readBody(listProjResp)
		if listProjResp.StatusCode != http.StatusOK || !strings.Contains(listProjBody, `"agent-choice-repo"`) {
			t.Fatalf("fleet list_projects status=%d body=%s", listProjResp.StatusCode, listProjBody)
		}

		// Record an agent and verify list_participants returns both the auto-granted human operator and the agent.
		if _, err := service.Create(ctx, app.Actor{ID: "operator", Human: true, Capabilities: map[string]struct{}{"resource:write": {}}}, domain.ResourceAgent, "agent-choice-repo", "fleet-seed-agent", domain.Agent{Base: domain.Base{ID: "agent_codex"}, DisplayName: "Codex", Kind: "codex", Status: "active", Source: domain.Source{System: "codex"}}, "test"); err != nil {
			t.Fatal(err)
		}
		partResp := mcpCall(t, mcpURL, headers, 703, "list_participants", `{"project_id":"agent-choice-repo"}`)
		partBody := readBody(partResp)
		if partResp.StatusCode != http.StatusOK || strings.Contains(partBody, `"isError":true`) ||
			!strings.Contains(partBody, `"type":"human"`) || !strings.Contains(partBody, `"agent_codex"`) {
			t.Fatalf("list_participants status=%d body=%s", partResp.StatusCode, partBody)
		}

		// Immediately create a task in the brand-new project with zero token rotation.
		taskResp := mcpCall(t, mcpURL, headers, 704, "create_task", `{"project_id":"agent-choice-repo","title":"First defect","priority":"high","status":"ready","idempotency_key":"fleet-task-1"}`)
		taskBody := readBody(taskResp)
		if taskResp.StatusCode != http.StatusOK || strings.Contains(taskBody, `"isError":true`) || !strings.Contains(taskBody, `"First defect"`) {
			t.Fatalf("fleet create_task status=%d body=%s", taskResp.StatusCode, taskBody)
		}
		var createdTaskID string
		if err := repository.Pool().QueryRow(ctx, `SELECT id FROM resources WHERE project_id='agent-choice-repo' AND kind='task' LIMIT 1`).Scan(&createdTaskID); err != nil {
			t.Fatal(err)
		}
		// Agent can claim -> working -> review, but cannot self-accept completed.
		if body := readBody(mcpCall(t, mcpURL, headers, 708, "claim_task", `{"project_id":"agent-choice-repo","task_id":"`+createdTaskID+`","expected_version":1,"idempotency_key":"fleet-claim-1"}`)); strings.Contains(body, `"isError":true`) {
			t.Fatalf("fleet claim_task failed: %s", body)
		}
		if body := readBody(mcpCall(t, mcpURL, headers, 709, "transition_task", `{"project_id":"agent-choice-repo","task_id":"`+createdTaskID+`","status":"working","expected_version":2,"idempotency_key":"fleet-work-1"}`)); strings.Contains(body, `"isError":true`) || !strings.Contains(body, `"working"`) {
			t.Fatalf("fleet transition_task working failed: %s", body)
		}
		if body := readBody(mcpCall(t, mcpURL, headers, 710, "request_review", `{"project_id":"agent-choice-repo","task_id":"`+createdTaskID+`","reason":"Ready for review","expected_version":3,"idempotency_key":"fleet-review-1"}`)); strings.Contains(body, `"isError":true`) || !strings.Contains(body, `"review"`) {
			t.Fatalf("fleet request_review failed: %s", body)
		}
		if body := readBody(mcpCall(t, mcpURL, headers, 711, "transition_task", `{"project_id":"agent-choice-repo","task_id":"`+createdTaskID+`","status":"completed","expected_version":4,"idempotency_key":"fleet-complete-denied"}`)); !strings.Contains(body, `"isError":true`) {
			t.Fatalf("non-human agent transitioned task to completed: %s", body)
		}

		// Disabling fleet access on the project immediately removes it from list_projects and blocks access.
		fleetActivity := readBody(mcpCall(t, mcpURL, headers, 712, "list_portfolio_activity", `{"project_id":"agent-choice-repo"}`))
		if strings.Contains(fleetActivity, `"isError":true`) || !strings.Contains(fleetActivity, `"project_id":"agent-choice-repo"`) || strings.Contains(fleetActivity, projectID) {
			t.Fatalf("unexpected scoped fleet activity: %s", fleetActivity)
		}
		if err := repository.SetProjectFleetAccess(ctx, "agent-choice-repo", false); err != nil {
			t.Fatal(err)
		}
		afterDisableList := readBody(mcpCall(t, mcpURL, headers, 705, "list_projects", `{}`))
		if strings.Contains(afterDisableList, `"agent-choice-repo"`) {
			t.Fatalf("disabled project still visible in fleet list_projects: %s", afterDisableList)
		}
		afterDisableTask := readBody(mcpCall(t, mcpURL, headers, 706, "list_tasks", `{"project_id":"agent-choice-repo"}`))
		if !strings.Contains(afterDisableTask, `"isError":true`) {
			t.Fatalf("disabled project still accessible via fleet list_tasks: %s", afterDisableTask)
		}
		afterDisableActivity := readBody(mcpCall(t, mcpURL, headers, 713, "list_portfolio_activity", `{"project_id":"agent-choice-repo"}`))
		if !strings.Contains(afterDisableActivity, `"isError":true`) || !strings.Contains(afterDisableActivity, "operation denied") {
			t.Fatalf("disabled project still accessible via fleet activity: %s", afterDisableActivity)
		}
	})

	t.Run("least privilege Sentry project heartbeat is visible without tasks", func(t *testing.T) {
		const project = "sentry-empty-http"
		if _, err := repository.EnsureProject(ctx, project, "Operator-owned project"); err != nil {
			t.Fatal(err)
		}
		created, err := auth.CreateServiceTokenWithMetadata(ctx, repository.Pool(), "sentry-http-publisher", "Read-only Sentry publisher", "source:sentry", []string{project}, []string{"event:ingest", "source:sentry"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		headers := map[string]string{"Authorization": "Bearer " + created.Token, "Content-Type": "application/json"}
		collected := time.Now().UTC().Add(-20 * time.Hour).Truncate(time.Microsecond)
		observation := domain.ProjectObservation{ExternalID: "Software/empty-http", Name: "Source-reported project", Path: "/source/empty-http", Status: "Active", Reason: "Recent activity", CollectedAt: collected, ScanStatus: "complete", TaskCount: 0}
		payload, _ := json.Marshal(observation)
		event := domain.Event{ProjectID: project, Type: "project.observed", SubjectType: domain.ResourceProject, SubjectID: "source-id", SourceSystem: "sentry", SourceEventID: "empty-http-scan", SourceSequence: 1, Payload: payload}
		body, _ := json.Marshal(map[string]any{"events": []domain.Event{event}})
		post := func(project string, content []byte) *http.Response {
			return rawRequest(t, http.MethodPost, adapter.URL+"/api/v1/ingest?project_id="+project, bytes.NewReader(content), headers, nil)
		}
		for retry := 0; retry < 2; retry++ {
			response := post(project, body)
			if response.StatusCode != http.StatusAccepted {
				t.Fatalf("heartbeat status=%d body=%s", response.StatusCode, readBody(response))
			}
			_ = response.Body.Close()
		}
		response := api(http.MethodGet, "/api/v1/workspace?project_id="+project, nil, nil)
		var snapshot app.WorkspaceSnapshot
		if response.StatusCode != http.StatusOK {
			t.Fatalf("workspace status=%d body=%s", response.StatusCode, readBody(response))
		}
		if err := json.NewDecoder(response.Body).Decode(&snapshot); err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if len(snapshot.Resources.Tasks) != 0 || len(snapshot.Sources) != 1 || snapshot.Sources[0].LastCollectedAt == nil || !snapshot.Sources[0].LastCollectedAt.Equal(collected) || snapshot.Sources[0].LastReceivedAt.Sub(collected) < 19*time.Hour || snapshot.Sources[0].ProjectObservation.TaskCount != 0 {
			t.Fatalf("zero-task freshness=%+v", snapshot)
		}
		response = api(http.MethodGet, "/api/v1/overview?project_id="+project, nil, nil)
		var overview struct {
			Sources []app.WorkspaceSource `json:"sources"`
		}
		if response.StatusCode != http.StatusOK {
			t.Fatalf("overview status=%d body=%s", response.StatusCode, readBody(response))
		}
		if err := json.NewDecoder(response.Body).Decode(&overview); err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if len(overview.Sources) != 1 || !overview.Sources[0].LastCollectedAt.Equal(collected) {
			t.Fatalf("overview omitted heartbeat=%+v", overview)
		}
		// Scope checks precede ingestion; a publisher cannot provision a project.
		denied := post("unprovisioned-http-project", body)
		expectHTTPProblem(t, denied, http.StatusForbidden, "capability_denied")
		var exists bool
		if err := repository.Pool().QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM projects WHERE id='unprovisioned-http-project')`).Scan(&exists); err != nil || exists {
			t.Fatalf("publisher provisioned unknown project=%v err=%v", exists, err)
		}
		// Typed source metadata cannot smuggle canonical resource replacements.
		event.SourceEventID, event.SourceSequence = "empty-http-authority", 2
		var privileged map[string]any
		_ = json.Unmarshal(payload, &privileged)
		privileged["membership"] = []string{"project:all"}
		event.Payload, _ = json.Marshal(privileged)
		body, _ = json.Marshal(map[string]any{"events": []domain.Event{event}})
		expectHTTPProblem(t, post(project, body), http.StatusBadRequest, "validation_failed")
		var name string
		if err := repository.Pool().QueryRow(ctx, `SELECT name FROM projects WHERE id=$1`, project).Scan(&name); err != nil || name != "Operator-owned project" {
			t.Fatalf("canonical name=%s err=%v", name, err)
		}
	})

	t.Run("typed participant requests cross REST MCP and human boundaries", func(t *testing.T) {
		const project = "coordination-http"
		if _, err := repository.EnsureProject(ctx, project, "Coordination HTTP"); err != nil {
			t.Fatal(err)
		}
		caps := []string{"event:ingest", "source:codex", "coordination:create", "coordination:read", "coordination:respond", "coordination:resolve", "coordination:cancel", "overview:read"}
		owner, err := auth.CreateServiceTokenWithMetadata(ctx, repository.Pool(), "coord-owner", "Owner", "agent:http-owner", []string{project}, caps, nil)
		if err != nil {
			t.Fatal(err)
		}
		recipient, err := auth.CreateServiceTokenWithMetadata(ctx, repository.Pool(), "coord-recipient", "Recipient", "agent:http-recipient", []string{project}, caps, nil)
		if err != nil {
			t.Fatal(err)
		}
		outsider, err := auth.CreateServiceTokenWithMetadata(ctx, repository.Pool(), "coord-outsider", "Outsider", "agent:http-outsider", []string{project}, []string{"coordination:read", "coordination:respond", "overview:read"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		publisher, err := auth.CreateServiceTokenWithMetadata(ctx, repository.Pool(), "coord-sentry", "Publisher", "source:sentry", []string{project}, []string{"event:ingest", "source:sentry"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		call := func(token, method, path string, input any, idem string, version int64) *http.Response {
			t.Helper()
			var body io.Reader
			if input != nil {
				raw, _ := json.Marshal(input)
				body = bytes.NewReader(raw)
			}
			headers := map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}
			if idem != "" {
				headers["Idempotency-Key"] = idem
			}
			if version > 0 {
				headers["If-Match"] = strconv.FormatInt(version, 10)
			}
			return rawRequest(t, method, adapter.URL+path+"?project_id="+project, body, headers, nil)
		}
		for _, identity := range []struct{ actor, token string }{{"agent:http-owner", owner.Token}, {"agent:http-recipient", recipient.Token}} {
			at := time.Now().UTC()
			payload, _ := json.Marshal(domain.AgentObservation{AgentID: identity.actor, InstanceID: "http-test-instance", DisplayName: identity.actor + " display", Status: "idle", ObservedAt: at})
			event := domain.Event{ProjectID: project, SubjectType: domain.ResourceAgent, SubjectID: "forged", Type: "agent.observed", SourceSystem: "codex", SourceEventID: identity.actor + "-presence", SourceSequence: 1, Payload: payload}
			response := call(identity.token, http.MethodPost, "/api/v1/ingest", map[string]any{"events": []domain.Event{event}}, "", 0)
			if response.StatusCode != http.StatusAccepted {
				t.Fatalf("runtime ingest=%d body=%s", response.StatusCode, readBody(response))
			}
			_ = response.Body.Close()
		}

		// A source-only runtime credential cannot select legacy event names to
		// bypass the actor-bound report contract and target another participant.
		protected := []struct {
			kind      domain.ResourceType
			id, event string
			value     any
		}{
			{domain.ResourceTask, "human-http-task", "task.completed", domain.Task{Base: domain.Base{ID: "human-http-task"}, Title: "Human task", OwnerID: "human", Status: "working", Description: "Preserve manual content", Priority: "high", Dependencies: []string{}}},
			{domain.ResourceRun, "other-http-run", "run.cancelled", domain.Run{Base: domain.Base{ID: "other-http-run"}, AgentID: "agent:other", Status: "running", Capabilities: []string{}}},
			{domain.ResourceSession, "other-http-session", "session.closed", domain.Session{Base: domain.Base{ID: "other-http-session"}, AgentID: "agent:other", Status: "active"}},
			{domain.ResourceApproval, "human-http-approval", "approval.resolved", domain.Approval{Base: domain.Base{ID: "human-http-approval"}, Status: "pending", RequestedBy: "human", Reason: "Human approval", ExpiresAt: time.Now().Add(time.Hour)}},
		}
		for _, target := range protected {
			created, err := service.Create(ctx, setupActor, target.kind, project, "protected-create-"+target.id, target.value, "")
			if err != nil {
				t.Fatal(err)
			}
			attack := domain.Event{ProjectID: project, SubjectType: target.kind, SubjectID: target.id, Type: target.event, SourceSystem: "codex", SourceEventID: "legacy-attack-" + target.id, SourceSequence: 2, Payload: json.RawMessage(`{}`)}
			expectHTTPProblem(t, call(owner.Token, http.MethodPost, "/api/v1/ingest", map[string]any{"events": []domain.Event{attack}}, "", 0), http.StatusForbidden, "capability_denied")
			raw, err := repository.Get(ctx, project, target.kind, target.id)
			if err != nil {
				t.Fatal(err)
			}
			var original, actual any
			_ = json.Unmarshal(created.Resource, &original)
			_ = json.Unmarshal(raw, &actual)
			a, _ := json.Marshal(original)
			b, _ := json.Marshal(actual)
			if !bytes.Equal(a, b) {
				t.Fatalf("API runtime changed protected %s", target.id)
			}
		}
		input := app.CreateCoordinationInput{ID: "http-request", Kind: "context", Title: "Share context", Body: "Private participant context", Recipient: domain.CoordinationRecipient{Type: "agent", ID: "agent:http-recipient"}}
		response := call(owner.Token, http.MethodPost, "/api/v1/requests", input, "http-coord-create", 0)
		if response.StatusCode != http.StatusCreated || response.Header.Get("ETag") != "1" {
			t.Fatalf("request create=%d body=%s", response.StatusCode, readBody(response))
		}
		var request domain.CoordinationRequest
		if err := json.NewDecoder(response.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if request.OwnerID != "agent:http-owner" || request.OwnerType != "agent" || request.EvidenceIDs == nil {
			t.Fatalf("server attribution=%+v", request)
		}
		expectHTTPProblem(t, call(publisher.Token, http.MethodPost, "/api/v1/requests", input, "source-forbidden", 0), http.StatusForbidden, "capability_denied")
		expectHTTPProblem(t, call(outsider.Token, http.MethodGet, "/api/v1/requests/http-request", nil, "", 0), http.StatusNotFound, "not_found")
		response = call(outsider.Token, http.MethodGet, "/api/v1/requests", nil, "", 0)
		var page app.Page
		if err := json.NewDecoder(response.Body).Decode(&page); err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if len(page.Items) != 0 {
			t.Fatal("recipient list leaked")
		}
		expectHTTPProblem(t, call(recipient.Token, http.MethodPost, "/api/v1/requests/http-request/respond", app.CoordinationActionInput{Body: "Context supplied"}, "missing-version", 0), http.StatusPreconditionRequired, "version_required")
		expectHTTPProblem(t, call(outsider.Token, http.MethodPost, "/api/v1/requests/http-request/respond", app.CoordinationActionInput{Body: "Wrong actor"}, "outside-response", 1), http.StatusForbidden, "capability_denied")
		response = call(recipient.Token, http.MethodPost, "/api/v1/requests/http-request/respond", app.CoordinationActionInput{Body: "Context supplied"}, "http-coord-response", 1)
		if response.StatusCode != http.StatusOK {
			t.Fatalf("response=%d body=%s", response.StatusCode, readBody(response))
		}
		_ = response.Body.Close()
		response = call(recipient.Token, http.MethodPost, "/api/v1/requests/http-request/respond", app.CoordinationActionInput{Body: "Context supplied"}, "http-coord-response", 1)
		if response.StatusCode != http.StatusOK || response.Header.Get("Idempotency-Replayed") != "true" {
			t.Fatalf("response retry=%d body=%s", response.StatusCode, readBody(response))
		}
		_ = response.Body.Close()
		headers := map[string]string{"Authorization": "Bearer " + owner.Token}
		mcpInput := `{"id":"mcp-human-request","kind":"help","title":"Explicit human decision","body":"Recorded reason","recipient":{"type":"human","id":"httpapi-operator"},"escalation_reason":"Need the designated human's judgment","idempotency_key":"mcp-human-create"}`
		mcpResponse := mcpCall(t, adapter.URL+"/api/v1/mcp?project_id="+project, headers, 501, "create_coordination_request", mcpInput)
		if body := readBody(mcpResponse); mcpResponse.StatusCode != http.StatusOK || strings.Contains(body, `"isError":true`) || !strings.Contains(body, "mcp-human-request") {
			t.Fatalf("MCP typed create=%s", body)
		}
		mcpResponse = mcpCall(t, adapter.URL+"/api/v1/mcp?project_id="+project, headers, 502, "list_coordination_requests", `{}`)
		if body := readBody(mcpResponse); mcpResponse.StatusCode != http.StatusOK || !strings.Contains(body, "mcp-human-request") {
			t.Fatalf("MCP scoped list=%s", body)
		}
		expectHTTPProblem(t, call(recipient.Token, http.MethodPost, "/api/v1/requests/mcp-human-request/respond", app.CoordinationActionInput{Body: "Pretend human"}, "machine-human", 1), http.StatusForbidden, "capability_denied")
		humanResponse := api(http.MethodPost, "/api/v1/requests/mcp-human-request/respond?project_id="+project, strings.NewReader(`{"body":"Human's explicit response"}`), mutationHeaders("human-coord-response", 1))
		if humanResponse.StatusCode != http.StatusOK {
			t.Fatalf("human response=%d body=%s", humanResponse.StatusCode, readBody(humanResponse))
		}
		if err := json.NewDecoder(humanResponse.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		_ = humanResponse.Body.Close()
		if request.Response.ActorID != "httpapi-operator" {
			t.Fatalf("human override attributed as agent=%+v", request)
		}
		mcpResponse = mcpCall(t, adapter.URL+"/api/v1/mcp?project_id="+project, headers, 503, "act_coordination_request", `{"request_id":"http-request","action":"resolve","expected_version":2,"idempotency_key":"mcp-resolve","note":"Context recorded"}`)
		if body := readBody(mcpResponse); mcpResponse.StatusCode != http.StatusOK || strings.Contains(body, `"isError":true`) || !strings.Contains(body, "resolved") {
			t.Fatalf("MCP resolve=%s", body)
		}
		response = api(http.MethodGet, "/api/v1/workspace?project_id="+project, nil, nil)
		var snapshot app.WorkspaceSnapshot
		if err := json.NewDecoder(response.Body).Decode(&snapshot); err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if len(snapshot.Resources.Requests) != 2 || len(snapshot.Resources.Agents) != 2 || len(snapshot.Resources.Runs) != 1 {
			t.Fatalf("snapshot requests=%+v", snapshot)
		}
		// An event-reader with no mailbox participation must receive neither replay
		// nor live request content. A visible sentinel proves the stream advanced.
		if _, err := repository.Pool().Exec(ctx, `INSERT INTO user_accounts(id,username,display_name,capabilities) VALUES('coord-event-reader','coord-event-reader','Event reader','{}')`); err != nil {
			t.Fatal(err)
		}
		if _, err := repository.Pool().Exec(ctx, `INSERT INTO project_memberships(project_id,user_id,capabilities) VALUES($1,'coord-event-reader',ARRAY['event:read','coordination:read','audit:read']::text[])`, project); err != nil {
			t.Fatal(err)
		}
		_, token, err := authManager.CreateSession(ctx, auth.User{ID: "coord-event-reader"}, "")
		if err != nil {
			t.Fatal(err)
		}
		cookie := &http.Cookie{Name: auth.DevCookieName, Value: token}
		legacyAudit := domain.AuditRecord{Base: domain.NewBase("coord-legacy-audit", project, time.Now().UTC()), ActorID: "agent:http-owner", Action: "respond.coordination_request", ResourceType: "coordination_request", ResourceID: "http-request", Outcome: "accepted", Details: json.RawMessage(`{"body":"Private historical response","request_body":"Private historical request"}`)}
		legacyRaw, _ := json.Marshal(legacyAudit)
		if _, err := repository.Pool().Exec(ctx, `INSERT INTO resources(project_id,kind,id,version,document,created_at,updated_at) VALUES($1,'audit',$2,1,$3,$4,$4)`, project, legacyAudit.ID, legacyRaw, legacyAudit.CreatedAt); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{"/api/v1/audit", "/api/v1/audit/" + legacyAudit.ID} {
			response := rawRequest(t, http.MethodGet, public.URL+path+"?project_id="+project, nil, nil, cookie)
			if response.StatusCode != http.StatusOK {
				t.Fatalf("audit read=%d body=%s", response.StatusCode, readBody(response))
			}
			if body := readBody(response); strings.Contains(body, "Private historical") || strings.Contains(body, "Private participant context") || strings.Contains(body, "Context supplied") || strings.Contains(body, "Human's explicit response") {
				t.Fatalf("audit request body leaked=%s", body)
			}
		}
		storedAudit, err := repository.Get(ctx, project, domain.ResourceAudit, legacyAudit.ID)
		if err != nil || !strings.Contains(string(storedAudit), "Private historical response") {
			t.Fatalf("read rewrote immutable audit=%s err=%v", storedAudit, err)
		}
		var retainedDetails int
		if err := repository.Pool().QueryRow(ctx, `SELECT count(*) FROM audit_records WHERE project_id=$1 AND resource_type='coordination_request' AND outcome='accepted' AND details IS NOT NULL`, project).Scan(&retainedDetails); err != nil || retainedDetails != 0 {
			t.Fatalf("new coordination audit retained bodies=%d err=%v", retainedDetails, err)
		}
		replay := rawRequest(t, http.MethodGet, public.URL+"/api/v1/events?project_id="+project, nil, nil, cookie)
		if body := readBody(replay); strings.Contains(body, "Private participant context") || strings.Contains(body, "mcp-human-request") {
			t.Fatalf("event replay leaked=%s", body)
		}
		streamCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		connection, handshake, err := websocket.Dial(streamCtx, "ws"+strings.TrimPrefix(public.URL, "http")+"/api/v1/stream?project_id="+project+"&after="+strconv.FormatInt(snapshot.Cursor, 10), &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {cookie.String()}, "Origin": {origin}}})
		if err != nil {
			if handshake != nil {
				t.Fatalf("stream=%d body=%s", handshake.StatusCode, readBody(handshake))
			}
			t.Fatal(err)
		}
		defer connection.CloseNow()
		raw, _ := json.Marshal(map[string]any{"resource": domain.CoordinationRequest{Base: domain.NewBase("hidden-live", project, time.Now()), OwnerID: "other", OwnerType: "agent", Recipient: domain.CoordinationRecipient{Type: "agent", ID: "elsewhere"}, Body: "Private live body"}})
		server.hub.Publish(domain.Event{ProjectID: project, Type: "coordination_request.created", SubjectType: domain.ResourceCoordinationRequest, SubjectID: "hidden-live", Payload: raw, Cursor: snapshot.Cursor + 1})
		server.hub.Publish(domain.Event{ProjectID: project, Type: "task.progress", SubjectType: domain.ResourceTask, SubjectID: "sentinel", Payload: json.RawMessage(`{}`), Cursor: snapshot.Cursor + 2})
		_, frame, err := connection.Read(streamCtx)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(frame), "Private live body") || !strings.Contains(string(frame), "task.progress") {
			t.Fatalf("live stream isolation=%s", frame)
		}
	})

	t.Run("bounded listener limits fail closed", func(t *testing.T) {
		exhaustBucket := func(key string) {
			t.Helper()
			server.limits.mu.Lock()
			defer server.limits.mu.Unlock()
			current, ok := server.limits.buckets[key]
			if !ok {
				current = bucket{entry: server.limits.lru.PushBack(key)}
			}
			current.tokens = -100
			current.last = server.limits.now()
			server.limits.buckets[key] = current
		}
		server.limits.mu.Lock()
		server.limits.sockets["httpapi-operator:"+projectID] = 5
		server.limits.mu.Unlock()
		streamLimited := api(http.MethodGet, "/api/v1/stream?project_id="+projectID, nil, nil)
		expectHTTPProblem(t, streamLimited, http.StatusTooManyRequests, "websocket_limit")

		exhaustBucket("artifact-download:httpapi-operator:" + projectID)
		downloadLimited := api(http.MethodGet, "/api/v1/artifacts/missing/content?project_id="+projectID, nil, nil)
		expectHTTPProblem(t, downloadLimited, http.StatusTooManyRequests, "rate_limited")

		exhaustBucket("portfolio-overviews:httpapi-operator")
		overviewsLimited := api(http.MethodGet, "/api/v1/portfolio/overviews", nil, nil)
		expectHTTPProblem(t, overviewsLimited, http.StatusTooManyRequests, "rate_limited")

		exhaustBucket("actor:httpapi-operator:" + projectID)
		actorLimited := api(http.MethodGet, "/api/v1/tasks?project_id="+projectID, nil, nil)
		expectHTTPProblem(t, actorLimited, http.StatusTooManyRequests, "rate_limited")
		server.limits.mu.Lock()
		delete(server.limits.buckets, "actor:httpapi-operator:"+projectID)
		server.limits.mu.Unlock()

		exhaustBucket("service:httpapi-service:" + projectID)
		adapterLimited := rawRequest(t, http.MethodPost, adapter.URL+"/api/v1/ingest?project_id="+projectID,
			strings.NewReader(`{"events":[]}`),
			map[string]string{"Authorization": "Bearer " + serviceToken, "Content-Type": "application/json"}, nil)
		expectHTTPProblem(t, adapterLimited, http.StatusTooManyRequests, "rate_limited")

		exhaustBucket("login:127.0.0.1")
		loginLimited := rawRequest(t, http.MethodGet, public.URL+"/api/v1/auth/login", nil, nil, nil)
		expectHTTPProblem(t, loginLimited, http.StatusTooManyRequests, "rate_limited")
	})

	t.Run("portfolio activity HTTP endpoint and MCP tool", func(t *testing.T) {
		resp := api(http.MethodGet, "/api/v1/projects", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("projects status=%d body=%s", resp.StatusCode, readBody(resp))
		}
		var projPage struct {
			Items []struct {
				ID             string `json:"id"`
				LastActivityAt string `json:"last_activity_at"`
			} `json:"items"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&projPage); err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		foundActivity := false
		for _, item := range projPage.Items {
			if item.ID == projectID && item.LastActivityAt != "" {
				foundActivity = true
			}
		}
		if !foundActivity {
			t.Fatalf("expected last_activity_at for %s in %+v", projectID, projPage.Items)
		}

		for _, badQuery := range []string{"?window=bad", "?cursor=0", "?limit=0"} {
			bad := api(http.MethodGet, "/api/v1/portfolio/activity"+badQuery, nil, nil)
			expectHTTPProblem(t, bad, http.StatusBadRequest, "validation_failed")
		}

		for _, window := range []string{"24h", "7d", "30d"} {
			okResp := api(http.MethodGet, "/api/v1/portfolio/activity?window="+window+"&limit=10", nil, nil)
			if okResp.StatusCode != http.StatusOK {
				t.Fatalf("portfolio activity window=%s status=%d body=%s", window, okResp.StatusCode, readBody(okResp))
			}
			var actPage app.PortfolioActivityPage
			if err := json.NewDecoder(okResp.Body).Decode(&actPage); err != nil {
				t.Fatal(err)
			}
			_ = okResp.Body.Close()
			if len(actPage.Items) == 0 {
				t.Fatalf("expected non-empty portfolio activity for window=%s", window)
			}
			if window == "24h" && actPage.NextCursor > 0 {
				nextResp := api(http.MethodGet, fmt.Sprintf("/api/v1/portfolio/activity?window=24h&limit=5&cursor=%d", actPage.NextCursor), nil, nil)
				if nextResp.StatusCode != http.StatusOK {
					t.Fatalf("paged portfolio activity status=%d body=%s", nextResp.StatusCode, readBody(nextResp))
				}
				_ = nextResp.Body.Close()
			}
		}

		mcpHeaders := map[string]string{"Authorization": "Bearer " + serviceToken}
		mcpResp := mcpCall(t, adapter.URL+"/api/v1/mcp", mcpHeaders, 91, "list_portfolio_activity", `{"window":"24h","limit":10}`)
		if mcpResp.StatusCode != http.StatusOK {
			t.Fatalf("mcp list_portfolio_activity status=%d body=%s", mcpResp.StatusCode, readBody(mcpResp))
		}
		body := readBody(mcpResp)
		if !strings.Contains(body, projectID) || strings.Contains(body, `"isError":true`) {
			t.Fatalf("unexpected mcp list_portfolio_activity response: %s", body)
		}
		mcpBad := mcpCall(t, adapter.URL+"/api/v1/mcp", mcpHeaders, 92, "list_portfolio_activity", `{"window":"nope"}`)
		badBody := readBody(mcpBad)
		if !strings.Contains(badBody, "window must be 24h, 7d, or 30d") {
			t.Fatalf("expected invalid window error from MCP, got: %s", badBody)
		}
	})

	t.Run("logout revokes the browser session", func(t *testing.T) {
		logout := api(http.MethodPost, "/api/v1/auth/logout", nil, mutationHeaders("logout", 0))
		if logout.StatusCode != http.StatusNoContent {
			t.Fatalf("logout status=%d body=%s", logout.StatusCode, readBody(logout))
		}
		_ = logout.Body.Close()
		after := api(http.MethodGet, "/api/v1/projects", nil, nil)
		expectHTTPProblem(t, after, http.StatusUnauthorized, "authentication_required")

		server.limits.mu.Lock()
		ipKey := "ip:127.0.0.1"
		current := server.limits.buckets[ipKey]
		current.tokens = -100
		current.last = server.limits.now()
		server.limits.buckets[ipKey] = current
		server.limits.mu.Unlock()
		ipLimited := rawRequest(t, http.MethodGet, public.URL+"/healthz", nil, nil, nil)
		expectHTTPProblem(t, ipLimited, http.StatusTooManyRequests, "rate_limited")
	})
}

func rawRequest(t *testing.T, method, target string, body io.Reader, headers map[string]string, cookie *http.Cookie) *http.Response {
	t.Helper()
	request, err := http.NewRequestWithContext(context.Background(), method, target, body)
	if err != nil {
		t.Fatal(err)
	}
	if cookie != nil {
		request.AddCookie(cookie)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func mcpCall(t *testing.T, endpoint string, headers map[string]string, id int, name, arguments string) *http.Response {
	t.Helper()
	body := fmt.Sprintf(
		`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":%q,"arguments":%s}}`,
		id, name, arguments,
	)
	requestHeaders := map[string]string{
		"Authorization": headers["Authorization"],
		"Content-Type":  "application/json",
		"Accept":        "application/json, text/event-stream",
	}
	return rawRequest(t, http.MethodPost, endpoint, bytes.NewBufferString(body), requestHeaders, nil)
}

func expectHTTPProblem(t *testing.T, response *http.Response, status int, code string) {
	t.Helper()
	defer response.Body.Close()
	if response.StatusCode != status {
		t.Fatalf("status=%d body=%s", response.StatusCode, readBody(response))
	}
	var problem Problem
	if err := json.NewDecoder(response.Body).Decode(&problem); err != nil {
		t.Fatal(err)
	}
	if problem.Code != code {
		t.Fatalf("problem=%+v", problem)
	}
}

func readBody(response *http.Response) string {
	value, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	return string(value)
}
