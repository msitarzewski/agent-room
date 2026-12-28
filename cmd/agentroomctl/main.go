package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/msitarzewski/agent-room/internal/adapters"
	"github.com/msitarzewski/agent-room/internal/app"
	"github.com/msitarzewski/agent-room/internal/auth"
	"github.com/msitarzewski/agent-room/internal/config"
	"github.com/msitarzewski/agent-room/internal/domain"
	"github.com/msitarzewski/agent-room/internal/postgres"
	"github.com/msitarzewski/agent-room/internal/version"
	"github.com/msitarzewski/agent-room/internal/webhook"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "agentroomctl:", err)
		os.Exit(1)
	}
}

func run() error {
	if len(os.Args) > 1 && os.Args[1] == "report" {
		return report(os.Args[2:])
	}
	for _, arg := range os.Args[1:] {
		if arg == "version" {
			fmt.Printf("agentroomctl %s commit=%s built=%s\n", version.Version, version.Commit, version.BuildTime)
			return nil
		}
	}
	cfg, command, err := config.Load(os.Args[1:])
	if err != nil {
		return err
	}
	if len(command) == 0 {
		return errors.New("command required: report, migrate, bootstrap, project, membership, service-token, webhook, projection, maintenance, doctor, version")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	repo, err := postgres.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer repo.Close()
	switch command[0] {
	case "migrate":
		if len(command) != 2 {
			return errors.New("usage: agentroomctl migrate up|status|verify")
		}
		switch command[1] {
		case "up":
			return postgres.Migrate(ctx, repo.Pool())
		case "status":
			status, err := postgres.MigrationStatus(ctx, repo.Pool())
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(status)
		case "verify":
			status, err := postgres.MigrationStatus(ctx, repo.Pool())
			if err != nil {
				return err
			}
			for _, item := range status {
				if item["status"] != "applied" {
					return fmt.Errorf("migration %v is %v", item["version"], item["status"])
				}
			}
			fmt.Println("schema verified")
			return nil
		default:
			return errors.New("usage: agentroomctl migrate up|status|verify")
		}
	case "doctor":
		if err := repo.Health(ctx); err != nil {
			return err
		}
		status, err := postgres.MigrationStatus(ctx, repo.Pool())
		if err != nil {
			return err
		}
		tokens, err := auth.ListServiceTokens(ctx, repo.Pool())
		if err != nil {
			return err
		}
		summary := auth.SummarizeServiceTokenExpiry(tokens, time.Now().UTC(), 14*24*time.Hour)
		fmt.Printf("database: ok\nmigrations: %d known\nartifact_dir: %s\nservice_tokens: %d active, %d expiring_within_14d, %d expired\n",
			len(status), cfg.ArtifactDir, summary.Active, len(summary.Expiring), len(summary.Expired))
		for _, item := range summary.Expired {
			fmt.Printf("warning: service token %s (%s, actor=%s) expired at %s\n", item.ID, item.Name, item.ActorID, item.ExpiresAt.UTC().Format(time.RFC3339))
		}
		for _, item := range summary.Expiring {
			fmt.Printf("warning: service token %s (%s, actor=%s) expires at %s\n", item.ID, item.Name, item.ActorID, item.ExpiresAt.UTC().Format(time.RFC3339))
		}
		return nil
	case "projection":
		if len(command) != 2 || command[1] != "rebuild" {
			return errors.New("usage: agentroomctl projection rebuild")
		}
		if err := repo.RebuildProjections(ctx); err != nil {
			return err
		}
		fmt.Println("projections rebuilt")
		return nil
	case "maintenance":
		if len(command) < 2 || command[1] != "prune-outbox" {
			return errors.New("usage: agentroomctl maintenance prune-outbox [--retention-days 7] [--apply]")
		}
		flags := flag.NewFlagSet("prune-outbox", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		retentionDays := 7
		apply := false
		flags.IntVar(&retentionDays, "retention-days", 7, "days of published outbox rows to retain (1-365)")
		flags.BoolVar(&apply, "apply", false, "delete eligible published outbox rows after backfilling source receipts")
		if err := flags.Parse(command[2:]); err != nil || flags.NArg() != 0 {
			return errors.New("usage: agentroomctl maintenance prune-outbox [--retention-days 7] [--apply]")
		}
		report, err := repo.PrunePublishedOutbox(ctx, retentionDays, apply)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(report)
	case "bootstrap":
		if len(command) != 5 {
			return errors.New("usage: agentroomctl bootstrap <project-id> <project-name> <oidc-subject> <email>")
		}
		capabilities := []string{"resource:read", "resource:write", "event:read", "event:ingest", "overview:read", "task:transition", "attention:manage", "approval:request", "approval:decide", "claim:review", "run:pause", "run:resume", "run:cancel", "run:message", "run:redirect", "webhook:manage"}
		return repo.Bootstrap(ctx, command[1], command[2], command[3], command[4], capabilities)
	case "project":
		if len(command) == 4 && command[1] == "fleet-access" && (command[3] == "enable" || command[3] == "disable") {
			enabled := command[3] == "enable"
			if err := repo.SetProjectFleetAccess(ctx, command[2], enabled); err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(map[string]any{"project_id": command[2], "fleet_access_enabled": enabled})
		}
		if len(command) != 4 || (command[1] != "create" && command[1] != "ensure") {
			return errors.New("usage: agentroomctl project create|ensure <project-id> <project-name> | fleet-access <project-id> enable|disable")
		}
		if command[1] == "ensure" {
			created, err := repo.EnsureProject(ctx, command[2], command[3])
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(map[string]any{"project_id": command[2], "created": created})
		}
		return repo.CreateProject(ctx, command[2], command[3])
	case "membership":
		if len(command) != 6 || command[1] != "grant" {
			return errors.New("usage: agentroomctl membership grant <project-id> <oidc-subject> <email> <capability,...>")
		}
		return repo.GrantMembership(ctx, command[2], command[3], command[4], splitCapabilities(command[5]))
	case "service-token":
		switch {
		case len(command) == 2 && command[1] == "list":
			items, err := auth.ListServiceTokens(ctx, repo.Pool())
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(map[string]any{"items": items})
		case (len(command) == 2 || len(command) == 3) && command[1] == "expiring":
			days := 14
			if len(command) == 3 {
				parsed, err := strconv.Atoi(command[2])
				if err != nil || parsed < 1 || parsed > 90 {
					return errors.New("window-days must be an integer from 1 to 90")
				}
				days = parsed
			}
			items, err := auth.ListServiceTokens(ctx, repo.Pool())
			if err != nil {
				return err
			}
			summary := auth.SummarizeServiceTokenExpiry(items, time.Now().UTC(), time.Duration(days)*24*time.Hour)
			return json.NewEncoder(os.Stdout).Encode(map[string]any{
				"within_days": days,
				"active":      summary.Active,
				"expiring":    summary.Expiring,
				"expired":     summary.Expired,
				"revoked":     summary.Revoked,
			})
		case len(command) == 3 && command[1] == "revoke":
			replayed, err := auth.RevokeServiceToken(ctx, repo.Pool(), command[2])
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(map[string]any{"id": command[2], "revoked": true, "replayed": replayed})
		case (len(command) == 7 || len(command) == 8) && command[1] == "create":
			var expiry *time.Time
			if len(command) == 8 {
				days, err := strconv.Atoi(command[7])
				if err != nil || days < 1 || days > 90 {
					return errors.New("expiry-days must be an integer from 1 to 90")
				}
				value := time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour)
				expiry = &value
			}
			created, err := auth.CreateServiceTokenWithMetadata(ctx, repo.Pool(), command[2], command[3], command[4], splitCapabilities(command[5]), splitCapabilities(command[6]), expiry)
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(created)
		case (len(command) == 6 || len(command) == 7 || len(command) == 8) && command[1] == "create-fleet":
			var expiry *time.Time
			if len(command) >= 7 && command[6] != "" {
				days, err := strconv.Atoi(command[6])
				if err != nil || days < 1 || days > 90 {
					return errors.New("expiry-days must be an integer from 1 to 90")
				}
				value := time.Now().UTC().Add(time.Duration(days) * 24 * time.Hour)
				expiry = &value
			}
			var excluded []string
			if len(command) == 8 {
				excluded = splitCapabilities(command[7])
			}
			created, err := auth.CreateFleetServiceTokenWithMetadata(ctx, repo.Pool(), command[2], command[3], command[4], excluded, splitCapabilities(command[5]), expiry)
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(created)
		default:
			return errors.New("usage: agentroomctl service-token create <id> <name> <actor-id> <project-id[,project-id...]> <capability,...> [expiry-days] | create-fleet <id> <name> <actor-id> <capability,...> [expiry-days] [exclude-project-id,...] | list | expiring [window-days] | revoke <id>")
		}
	case "webhook":
		gateway, err := webhook.New(cfg.SessionSecret, cfg.WebhookAllowedOrigins)
		if err != nil {
			return fmt.Errorf("AGENTROOM_WEBHOOK_ALLOWED_ORIGINS: %w", err)
		}
		service := app.NewService(repo, nil)
		service.SetWebhooks(gateway)
		return webhookCommand(ctx, service, command[1:], os.Stdout)
	default:
		return fmt.Errorf("unknown command %q", command[0])
	}
}

const webhookUsage = `usage: agentroomctl webhook create <project-id> <recipient-agent-id> <url> [event-type,...]
  | list <project-id>
  | enable|disable <project-id> <subscription-id>
  | deliveries <project-id> <subscription-id> [pending|delivering|delivered|dead|skipped] [cursor]
  | replay <project-id> <subscription-id> <delivery-id>`

// webhookCommand runs as the host operator through the same validated, audited
// service commands as the HTTP API. Only create prints a signing secret.
func webhookCommand(ctx context.Context, service *app.Service, args []string, out io.Writer) error {
	if len(args) < 2 {
		return errors.New(webhookUsage)
	}
	actor := app.Actor{Human: true, ID: "local-operator", Capabilities: map[string]struct{}{"webhook:manage": {}}}
	action, projectID, rest := args[0], args[1], args[2:]
	idem := "agentroomctl:" + service.NewID()
	var result any
	var err error
	switch {
	case action == "create" && (len(rest) == 2 || len(rest) == 3):
		input := app.CreateWebhookInput{Recipient: rest[0], URL: rest[1]}
		if len(rest) == 3 {
			input.EventTypes = splitCapabilities(rest[2])
		}
		result, _, err = service.CreateWebhook(ctx, actor, projectID, idem, input, "")
	case action == "list" && len(rest) == 0:
		var items []domain.WebhookSubscription
		items, err = service.Webhooks(ctx, actor, projectID)
		result = map[string]any{"items": items}
	case (action == "enable" || action == "disable") && len(rest) == 1:
		var current domain.WebhookSubscription
		if current, err = service.Webhook(ctx, actor, projectID, rest[0]); err == nil {
			result, _, err = service.SetWebhookEnabled(ctx, actor, projectID, rest[0], action == "enable", idem, current.Version, "")
		}
	case action == "deliveries" && len(rest) >= 1 && len(rest) <= 3:
		query := app.WebhookDeliveryQuery{}
		if len(rest) > 1 {
			query.Status = rest[1]
		}
		if len(rest) > 2 {
			query.Cursor = rest[2]
		}
		result, err = service.WebhookDeliveries(ctx, actor, projectID, rest[0], query)
	case action == "replay" && len(rest) == 2:
		result, _, err = service.ReplayWebhookDelivery(ctx, actor, projectID, rest[0], rest[1], idem, "")
	default:
		return errors.New(webhookUsage)
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(result)
}

func report(args []string) error {
	var options adapters.ReportOptions
	var batchStdin bool
	flags := flag.NewFlagSet("report", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&options.ProjectID, "project-id", "", "authorized project ID")
	flags.StringVar(&options.Runtime, "runtime", "codex", "codex, claude, hermes, antigravity, opencode, pi, or copilot")
	flags.StringVar(&options.AgentID, "agent-id", "", "authenticated token actor ID")
	flags.StringVar(&options.InstanceID, "instance-id", "", "stable reporter instance ID")
	flags.StringVar(&options.DisplayName, "display-name", "", "agent display name")
	flags.StringVar(&options.SessionID, "session-id", "", "actual native session ID; Codex defaults to CODEX_THREAD_ID")
	flags.StringVar(&options.DriverAgentID, "driver-agent-id", "", "optional parent/driver agent ID when driven by another agent")
	flags.StringVar(&options.ParentSessionID, "parent-session-id", "", "optional parent session ID when driven by another agent")
	flags.StringVar(&options.AgentStatus, "status", "active", "active, idle, blocked, or disconnected")
	flags.StringVar(&options.SessionStatus, "session-status", "", "active, idle, or closed")
	flags.StringVar(&options.RunID, "run-id", "", "optional explicit native run ID")
	flags.StringVar(&options.RunStatus, "run-status", "", "running, idle, blocked, completed, failed, or cancelled")
	flags.StringVar(&options.TaskID, "task-id", "", "canonical task ID for the explicitly identified run")
	flags.StringVar(&options.Summary, "summary", "", "optional bounded run metadata; never a transcript")
	flags.StringVar(&options.StateDir, "state-dir", "", "absolute owner-only durable state directory")
	flags.StringVar(&options.TokenFile, "token-file", "", "owner-only bearer token file")
	flags.StringVar(&options.AdapterURL, "adapter-url", "", "private HTTPS or loopback HTTP adapter endpoint")
	flags.DurationVar(&options.Timeout, "timeout", 5*time.Second, "HTTP timeout from 1s to 30s")
	flags.BoolVar(&batchStdin, "batch-stdin", false, "read trusted JSONL cockpit lanes from stdin (state-dir is the shared private queue root)")
	flags.BoolVar(&options.RetryOnly, "retry", false, "deliver only previously queued observations")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			flags.SetOutput(os.Stdout)
			flags.PrintDefaults()
			return nil
		}
		return errors.New("invalid report arguments; use agentroomctl report --help")
	}
	if flags.NArg() != 0 {
		return errors.New("report accepts named metadata flags only")
	}
	var result any
	var err error
	if batchStdin {
		result, err = adapters.BatchReport(os.Stdin, options)
	} else {
		result, err = adapters.Report(options)
	}
	if encodeErr := json.NewEncoder(os.Stdout).Encode(result); encodeErr != nil {
		return errors.New("report result cannot be written")
	}
	return err
}

func splitCapabilities(value string) []string {
	var result []string
	for _, capability := range strings.Split(value, ",") {
		if capability = strings.TrimSpace(capability); capability != "" {
			result = append(result, capability)
		}
	}
	return result
}
