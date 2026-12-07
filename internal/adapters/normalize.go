package adapters

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/msitarzewski/agent-room/internal/domain"
)

type Context struct {
	ProjectID      string
	ActorID        string
	AgentID        string
	RunID          string
	SessionID      string
	SourceSystem   string
	NativeEventID  string
	SourceSequence int64
	Now            func() time.Time
	NewID          func() string
}

var metadataToken = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]*$`)

// MetadataToken accepts bounded identifier syntax, never free-form messages.
func MetadataToken(value string, maximum int) string {
	if len(value) > maximum || !metadataToken.MatchString(value) {
		return ""
	}
	return value
}

// UsageCounts extracts only known nonnegative integer counters from native data.
func UsageCounts(raw json.RawMessage) map[string]int64 {
	var input map[string]json.RawMessage
	_ = json.Unmarshal(raw, &input)
	result := map[string]int64{}
	for _, key := range []string{"input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "total_tokens"} {
		var value int64
		if data, ok := input[key]; ok && string(data) != "null" && json.Unmarshal(data, &value) == nil && value >= 0 && value <= 1_000_000_000_000 {
			result[key] = value
		}
	}
	return result
}

func SourceSequence(base int64, offset int64) (int64, error) {
	if base < 0 || offset <= 0 || base > math.MaxInt64-offset {
		return 0, fmt.Errorf("invalid adapter source sequence")
	}
	return base + offset, nil
}

func (c Context) Event(eventType string, subjectType domain.ResourceType, subjectID string, payload any, occurredAt time.Time) (domain.Event, error) {
	if c.ProjectID == "" || c.ActorID == "" {
		return domain.Event{}, fmt.Errorf("adapter project and actor are required")
	}
	if occurredAt.IsZero() {
		if c.Now != nil {
			occurredAt = c.Now()
		} else {
			occurredAt = time.Now().UTC()
		}
	}
	id := ""
	if c.NewID != nil {
		id = c.NewID()
	} else {
		id = randomID()
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return domain.Event{}, err
	}
	event := domain.Event{ID: id, ProjectID: c.ProjectID, Type: eventType, SubjectType: subjectType, SubjectID: subjectID, ActorID: c.ActorID, OccurredAt: occurredAt.UTC(), SchemaVersion: 1, Payload: raw, SourceSystem: c.SourceSystem, SourceEventID: c.NativeEventID, SourceSequence: c.SourceSequence}
	if event.SourceSystem != "" && event.SourceEventID == "" {
		event.SourceEventID = StableSourceID(event.SourceSystem, eventType, subjectID, string(raw))
	}
	return event, nil
}

func StableSourceID(parts ...string) string {
	digest := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(digest[:])
}

func randomID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

// CockpitLane is explicit, trusted operator-supplied metadata for one native
// terminal lane. It contains no transcript and does not launch any worker.
type CockpitLane struct {
	ProjectID       string `json:"project_id"`
	Runtime         string `json:"runtime"`
	AgentID         string `json:"agent_id"`
	InstanceID      string `json:"instance_id"`
	DisplayName     string `json:"display_name"`
	SessionID       string `json:"session_id"`
	DriverAgentID   string `json:"driver_agent_id"`
	ParentSessionID string `json:"parent_session_id"`
	CockpitState    string `json:"cockpit_state"`
	AgentStatus     string `json:"agent_status"`
	SessionStatus   string `json:"session_status"`
	RunStatus       string `json:"run_status"`
	RunID           string `json:"run_id"`
	TaskID          string `json:"task_id"`
	Summary         string `json:"summary"`
	StateDir        string `json:"state_dir"`
	TokenFile       string `json:"token_file"`
	AdapterURL      string `json:"adapter_url"`
	Timeout         string `json:"timeout"`
}

// Normalize converts cockpit states to the existing report contract. A lane
// without a native run ID reports presence only; it never fabricates a run.
func (lane CockpitLane) Normalize(defaults ReportOptions) (ReportOptions, error) {
	var agent, session, run string
	switch lane.CockpitState {
	case "working":
		agent, session, run = "active", "active", "running"
	case "needs-you", "needs_input", "blocked":
		agent, session, run = "blocked", "active", "blocked"
	case "idle":
		agent, session, run = "idle", "idle", "idle"
	case "done":
		agent, session, run = "idle", "idle", "completed"
	case "exited":
		agent, session, run = "disconnected", "closed", "completed"
	default:
		return ReportOptions{}, fmt.Errorf("unknown cockpit_state")
	}
	if lane.SessionID == "" {
		return ReportOptions{}, fmt.Errorf("cockpit lane requires an explicit native session ID")
	}
	options := ReportOptions{
		ProjectID: lane.ProjectID, Runtime: lane.Runtime, AgentID: lane.AgentID,
		InstanceID: lane.InstanceID, DisplayName: lane.DisplayName, SessionID: lane.SessionID,
		DriverAgentID: lane.DriverAgentID, ParentSessionID: lane.ParentSessionID,
		AgentStatus: agent, SessionStatus: session, RunID: lane.RunID, RunStatus: lane.RunStatus,
		TaskID: lane.TaskID, Summary: lane.Summary, StateDir: lane.StateDir,
		TokenFile: lane.TokenFile, AdapterURL: lane.AdapterURL, Timeout: defaults.Timeout, Now: defaults.Now,
	}
	if options.RunID != "" && options.RunStatus == "" {
		options.RunStatus = run
	}
	for _, pair := range []struct {
		target *string
		value  string
	}{
		{&options.ProjectID, defaults.ProjectID}, {&options.TokenFile, defaults.TokenFile},
		{&options.AdapterURL, defaults.AdapterURL}, {&options.StateDir, defaults.StateDir},
	} {
		if *pair.target == "" {
			*pair.target = pair.value
		}
	}
	if lane.AgentStatus != "" {
		options.AgentStatus = lane.AgentStatus
	}
	if lane.SessionStatus != "" {
		options.SessionStatus = lane.SessionStatus
	}
	if lane.Timeout != "" {
		timeout, err := time.ParseDuration(lane.Timeout)
		if err != nil {
			return ReportOptions{}, fmt.Errorf("invalid cockpit timeout")
		}
		options.Timeout = timeout
	}
	endpoint, err := validateReport(&options)
	if err != nil {
		return ReportOptions{}, err
	}
	if lane.StateDir == "" {
		// Report binds each queue to a single identity. A shared batch root
		// therefore needs stable subdirectories rather than a shared queue.
		options.StateDir = filepath.Join(options.StateDir, StableSourceID(
			options.ProjectID, options.Runtime, options.AgentID, options.InstanceID, endpoint))
	}
	return options, nil
}
