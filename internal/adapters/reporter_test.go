package adapters

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func reportFixture(t *testing.T, endpoint string) ReportOptions {
	t.Helper()
	root := t.TempDir()
	token := filepath.Join(root, "token")
	if err := os.WriteFile(token, []byte("fixture-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	return ReportOptions{ProjectID: "project", Runtime: "codex", AgentID: "actual-agent", InstanceID: "workstation", DisplayName: "Actual coding agent", SessionID: "native-session", StateDir: filepath.Join(root, "state"), TokenFile: token, AdapterURL: endpoint,
		Now: func() time.Time { return time.Date(2026, 10, 15, 12, 0, 0, 0, time.UTC) }}
}

func TestReporterPersistsImmutableRetryBeforeDelivery(t *testing.T) {
	var bodies []string
	var mu sync.Mutex
	uncertain := true
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		bodies = append(bodies, string(body))
		fail := uncertain
		mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer fixture-token" || r.URL.Path != "/api/v1/ingest" || r.URL.Query().Get("project_id") != "project" {
			t.Error("invalid private publication contract")
		}
		if fail {
			connection, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = connection.Close()
			return
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()
	options := reportFixture(t, server.URL)
	result, err := Report(options)
	if err == nil || result.Pending != 1 {
		t.Fatalf("uncertain result=%+v err=%v", result, err)
	}
	if strings.Contains(err.Error(), "fixture-token") || strings.Contains(err.Error(), server.URL) {
		t.Fatal("transport error leaked private details")
	}
	data, err := os.ReadFile(filepath.Join(options.StateDir, "report.json"))
	if err != nil {
		t.Fatal(err)
	}
	var state reportState
	if err := json.Unmarshal(data, &state); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	firstBody := bodies[0]
	mu.Unlock()
	if len(state.Queue) != 1 || state.Queue[0].Body != firstBody {
		t.Fatal("HTTP body was not durably persisted before delivery")
	}
	var envelope struct {
		Events []struct {
			Type     string         `json:"type"`
			Sequence int64          `json:"source_sequence"`
			Payload  map[string]any `json:"payload"`
		} `json:"events"`
	}
	if err := json.Unmarshal([]byte(firstBody), &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.Events) != 2 || envelope.Events[0].Type != "agent.observed" || envelope.Events[1].Type != "session.observed" || envelope.Events[0].Payload["agent_id"] != options.AgentID || envelope.Events[1].Sequence <= envelope.Events[0].Sequence {
		t.Fatalf("metadata=%+v", envelope)
	}
	mu.Lock()
	uncertain = false
	mu.Unlock()
	options.RetryOnly = true
	options.SessionID = ""
	options.DisplayName = ""
	options.Now = func() time.Time { return state.Queue[0].ObservedAt.Add(time.Hour) }
	result, err = Report(options)
	mu.Lock()
	defer mu.Unlock()
	if err != nil || result.Delivered != 1 || result.Pending != 0 || len(bodies) != 2 || bodies[0] != bodies[1] {
		t.Fatalf("retry result=%+v err=%v", result, err)
	}
}

func TestReporterUsesOwnThreadEnvironmentAndNeverInventsRun(t *testing.T) {
	var body []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { body, _ = io.ReadAll(r.Body); w.WriteHeader(202) }))
	defer server.Close()
	t.Setenv("CODEX_THREAD_ID", "actual-child-thread")
	t.Setenv("CODEX_SESSION_ID", "different-parent-conversation")
	options := reportFixture(t, server.URL)
	options.SessionID = ""
	if _, err := Report(options); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "actual-child-thread") || strings.Contains(string(body), "different-parent-conversation") || strings.Contains(string(body), "run.observed") {
		t.Fatal("reporter inferred unrelated native identity")
	}
	options.RunStatus = "running"
	if _, err := Report(options); err == nil {
		t.Fatal("run status accepted without an explicit native run ID")
	}
}

func TestReporterRejectsScopeRemappingAndUnsafeTransport(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(202) }))
	defer server.Close()
	options := reportFixture(t, server.URL)
	if _, err := Report(options); err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(*ReportOptions){func(o *ReportOptions) { o.ProjectID = "different" }, func(o *ReportOptions) { o.AgentID = "different" }, func(o *ReportOptions) { o.InstanceID = "different" }, func(o *ReportOptions) { o.Runtime = "claude" }, func(o *ReportOptions) { o.AdapterURL = server.URL + "/api/v1/ingest?token=secret" }, func(o *ReportOptions) { o.AdapterURL = "http://outside.invalid" }, func(o *ReportOptions) { o.AdapterURL = "https://user:password@outside.invalid" }} {
		changed := options
		mutate(&changed)
		if _, err := Report(changed); err == nil {
			t.Fatal("scope remapping or unsafe endpoint accepted")
		}
	}
	if err := os.Chmod(options.TokenFile, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Report(options); err == nil {
		t.Fatal("world-readable bearer token accepted")
	}
}

func TestReporterDoesNotForwardBearerAcrossRedirect(t *testing.T) {
	forwarded := false
	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { forwarded = true; w.WriteHeader(202) }))
	defer outside.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, outside.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	result, err := Report(reportFixture(t, server.URL))
	if err == nil || result.Pending != 1 || forwarded {
		t.Fatalf("redirect result=%+v err=%v forwarded=%v", result, err, forwarded)
	}
}

func TestReporterQuarantinesOldOrRejectedBodiesWithoutRetimestamps(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }))
	defer server.Close()
	options := reportFixture(t, server.URL)
	if _, err := Report(options); err == nil {
		t.Fatal("unavailable source acknowledged")
	}
	before, _ := os.ReadFile(filepath.Join(options.StateDir, "report.json"))
	var original reportState
	_ = json.Unmarshal(before, &original)
	options.RetryOnly = true
	options.Now = func() time.Time { return original.Queue[0].ObservedAt.Add(31 * 24 * time.Hour) }
	result, err := Report(options)
	if err == nil || result.Pending != 0 || result.Quarantined != 1 {
		t.Fatalf("old result=%+v err=%v", result, err)
	}
	after, _ := os.ReadFile(filepath.Join(options.StateDir, "report.json"))
	var retained reportState
	_ = json.Unmarshal(after, &retained)
	if retained.Queue[0].Body != original.Queue[0].Body || !retained.Queue[0].ObservedAt.Equal(original.Queue[0].ObservedAt) {
		t.Fatal("quarantine changed the original observation")
	}
}

func TestReporterExplicitRunLinksAndPrivateSingleWriterState(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), `"run_id":"actual-native-run"`) || !strings.Contains(string(body), `"task_id":"canonical-task"`) {
			t.Error("explicit run linkage missing")
		}
		w.WriteHeader(202)
	}))
	defer server.Close()
	options := reportFixture(t, server.URL)
	options.RunID = "actual-native-run"
	options.RunStatus = "running"
	options.TaskID = "canonical-task"
	options.Summary = "Bounded source task"
	if _, err := Report(options); err != nil {
		t.Fatal(err)
	}
	lock, err := lockReportDirectory(options.StateDir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := Report(options); err == nil {
		t.Fatal("second writer acquired report state")
	}
	info, err := os.Stat(filepath.Join(options.StateDir, "report.json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal("report state is not private")
	}
}

func TestReporterSupportsExtendedRuntimesAndDriverLineage(t *testing.T) {
	var captured string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		captured = string(body)
		w.WriteHeader(202)
	}))
	defer server.Close()

	for _, runtimeName := range []string{"antigravity", "opencode", "pi", "copilot"} {
		options := reportFixture(t, server.URL)
		options.Runtime = runtimeName
		options.DriverAgentID = "agent_antigravity"
		options.ParentSessionID = "parent-sess-1"
		options.RunID = "run-" + runtimeName
		options.RunStatus = "running"
		if runtimeName == "antigravity" {
			t.Setenv("ANTIGRAVITY_CONVERSATION_ID", "conv-agy-1")
			options.SessionID = ""
			options.DriverAgentID = ""
			options.ParentSessionID = ""
		}
		if _, err := Report(options); err != nil {
			t.Fatalf("runtime %s failed: %v", runtimeName, err)
		}
		if runtimeName == "antigravity" && !strings.Contains(captured, `"session_id":"conv-agy-1"`) {
			t.Fatalf("antigravity session env fallback missing: %s", captured)
		}
		if runtimeName != "antigravity" && (!strings.Contains(captured, `"driver_agent_id":"agent_antigravity"`) || !strings.Contains(captured, `"parent_session_id":"parent-sess-1"`)) {
			t.Fatalf("lineage missing for %s: %s", runtimeName, captured)
		}
	}

	selfDriven := reportFixture(t, server.URL)
	selfDriven.DriverAgentID = selfDriven.AgentID
	if _, err := Report(selfDriven); err == nil {
		t.Fatal("self-driven report accepted")
	}
	badLineage := reportFixture(t, server.URL)
	badLineage.ParentSessionID = "bad\nline"
	if _, err := Report(badLineage); err == nil {
		t.Fatal("control character in parent_session_id accepted")
	}
}

func TestCockpitLaneNormalization(t *testing.T) {
	defaults := reportFixture(t, "http://127.0.0.1:9091")
	lane := CockpitLane{Runtime: "claude", AgentID: "worker", InstanceID: "instance", DisplayName: "Worker", SessionID: "native-session", DriverAgentID: "driver", ParentSessionID: "parent", RunID: "run", TaskID: "task", Summary: "Working on task"}
	for _, tc := range []struct {
		state, agent, session, run string
	}{
		{"working", "active", "active", "running"},
		{"needs-you", "blocked", "active", "blocked"},
		{"needs_input", "blocked", "active", "blocked"},
		{"blocked", "blocked", "active", "blocked"},
		{"idle", "idle", "idle", "idle"},
		{"done", "idle", "idle", "completed"},
		{"exited", "disconnected", "closed", "completed"},
	} {
		t.Run(tc.state, func(t *testing.T) {
			lane.CockpitState = tc.state
			opts, err := lane.Normalize(defaults)
			if err != nil {
				t.Fatal(err)
			}
			if opts.AgentStatus != tc.agent || opts.SessionStatus != tc.session || opts.RunStatus != tc.run ||
				opts.ProjectID != defaults.ProjectID || opts.DriverAgentID != lane.DriverAgentID ||
				opts.ParentSessionID != lane.ParentSessionID || opts.TaskID != lane.TaskID ||
				opts.Summary != lane.Summary || opts.TokenFile != defaults.TokenFile || opts.AdapterURL != defaults.AdapterURL ||
				filepath.Dir(opts.StateDir) != defaults.StateDir || opts.Timeout != 5*time.Second {
				t.Fatalf("normalized report = %+v", opts)
			}
		})
	}
	lane.CockpitState = "working"
	lane.AgentStatus, lane.SessionStatus, lane.RunStatus = "idle", "closed", "failed"
	lane.ProjectID, lane.StateDir, lane.TokenFile, lane.AdapterURL, lane.Timeout = "other", defaults.StateDir, "other-token", "http://localhost:9091", "10s"
	opts, err := lane.Normalize(defaults)
	if err != nil || opts.AgentStatus != "idle" || opts.SessionStatus != "closed" || opts.RunStatus != "failed" ||
		opts.ProjectID != "other" || opts.StateDir != lane.StateDir || opts.TokenFile != lane.TokenFile ||
		opts.AdapterURL != lane.AdapterURL || opts.Timeout != 10*time.Second {
		t.Fatalf("overrides = %+v, %v", opts, err)
	}
	for _, mutate := range []func(*CockpitLane){
		func(l *CockpitLane) { l.CockpitState = "unknown" },
		func(l *CockpitLane) { l.SessionID = "" },
		func(l *CockpitLane) { l.Timeout = "invalid" },
		func(l *CockpitLane) { l.AgentStatus = "unknown" },
		func(l *CockpitLane) { l.RunID = "" },
	} {
		changed := lane
		mutate(&changed)
		if _, err := changed.Normalize(defaults); err == nil {
			t.Fatal("invalid lane accepted")
		}
	}
	lane.RunID, lane.RunStatus, lane.TaskID, lane.Summary = "", "", "", ""
	if opts, err := lane.Normalize(defaults); err != nil || opts.RunStatus != "" {
		t.Fatalf("presence-only lane invented a run: %+v, %v", opts, err)
	}
}

func TestBatchReportDeliversIndependentLanes(t *testing.T) {
	type event struct {
		Type    string         `json:"type"`
		Payload map[string]any `json:"payload"`
	}
	type envelope struct {
		Events []event `json:"events"`
	}
	bodies := make(chan envelope, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body envelope
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if r.URL.Query().Get("project_id") != "project" || r.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Error("report did not reuse authorization defaults")
		}
		bodies <- body
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()
	defaults := reportFixture(t, server.URL)
	first := `{"runtime":"codex","agent_id":"worker-a","instance_id":"a","display_name":"Worker A","session_id":"session-a","driver_agent_id":"driver","parent_session_id":"parent","cockpit_state":"needs-you","run_id":"run","task_id":"task","summary":"Awaiting input"}`
	second := `{"runtime":"claude","agent_id":"worker-b","instance_id":"b","display_name":"Worker B","session_id":"session-b","cockpit_state":"exited"}`
	// Exact limit with whitespace and no final newline is permitted.
	second += strings.Repeat(" ", maxCockpitLineBytes-len(second))
	results, err := BatchReport(strings.NewReader(first+"\n"+second), defaults)
	if err != nil || len(results) != 2 || results[0].Delivered != 1 || results[1].Delivered != 1 || results[1].Line != 2 {
		t.Fatalf("batch = %+v, %v", results, err)
	}
	a, b := <-bodies, <-bodies
	if len(a.Events) != 3 || a.Events[0].Payload["status"] != "blocked" ||
		a.Events[1].Payload["status"] != "active" || a.Events[2].Payload["status"] != "blocked" ||
		a.Events[2].Payload["task_id"] != "task" || a.Events[2].Payload["summary"] != "Awaiting input" ||
		a.Events[2].Payload["parent_session_id"] != "parent" || a.Events[0].Payload["driver_agent_id"] != "driver" ||
		len(b.Events) != 2 || b.Events[0].Payload["status"] != "disconnected" || b.Events[1].Payload["status"] != "closed" {
		t.Fatalf("unexpected metadata: %+v %+v", a, b)
	}
	// Same lanes reuse their durable queues on subsequent batches.
	if results, err = BatchReport(strings.NewReader(first+"\n"+second), defaults); err != nil || len(results) != 2 {
		t.Fatalf("repeat batch = %+v, %v", results, err)
	}
	entries, err := os.ReadDir(defaults.StateDir)
	if err != nil || len(entries) != 2 {
		t.Fatalf("expected two independent queues, got %v, %v", entries, err)
	}
}

func TestBatchReportRejectsInvalidJSONL(t *testing.T) {
	defaults := reportFixture(t, "http://127.0.0.1:9091")
	for _, tc := range []struct{ input, want string }{
		{`{invalid`, "invalid cockpit JSON"},
		{`null`, "invalid cockpit JSON"},
		{`[]`, "invalid cockpit JSON"},
		{`{} {}`, "invalid cockpit JSON"},
		{`{"unexpected":"private-body"}`, "invalid cockpit JSON"},
		{`{"cockpit_state":"unknown"}`, "unknown cockpit_state"},
		{strings.Repeat(" ", maxCockpitLineBytes+1), "32 KiB"},
		{strings.Repeat(" ", maxCockpitLineBytes+100), "32 KiB"},
	} {
		results, err := BatchReport(strings.NewReader(tc.input), defaults)
		if err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "line 1") ||
			strings.Contains(err.Error(), "private-body") || len(results) != 0 {
			t.Fatalf("batch = %+v, %v; want %s", results, err, tc.want)
		}
	}
	defaults.RetryOnly = true
	if _, err := BatchReport(strings.NewReader(""), defaults); err == nil {
		t.Fatal("batch accepted retry-only")
	}
}

func TestBatchReportPreservesPendingQueueAndContinues(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	defer server.Close()
	defaults := reportFixture(t, server.URL)
	lane := `{"runtime":"codex","agent_id":"worker","instance_id":"instance","display_name":"Worker","session_id":"session","cockpit_state":"working"}`
	results, err := BatchReport(strings.NewReader(lane+"\n"+lane), defaults)
	if err == nil || len(results) != 2 || results[0].Pending != 1 || results[1].Pending != 2 || results[0].Error == "" {
		t.Fatalf("pending batch = %+v, %v", results, err)
	}
	if err := os.Chmod(defaults.StateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	results, err = BatchReport(strings.NewReader(lane), defaults)
	if err == nil || len(results) != 1 || results[0].Error == "" {
		t.Fatalf("unsafe batch state root accepted: %+v, %v", results, err)
	}
}
