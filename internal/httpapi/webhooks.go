package httpapi

import (
	"net/http"
	"strconv"

	"github.com/msitarzewski/agent-room/internal/app"
)

// registerWebhookRoutes is mounted on the public listener only. The adapter
// listener and MCP never expose webhook administration to service tokens.
func (s *Server) registerWebhookRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/webhooks", s.listWebhooks)
	mux.HandleFunc("POST /api/v1/webhooks", s.createWebhook)
	mux.HandleFunc("GET /api/v1/webhooks/{id}", s.getWebhook)
	mux.HandleFunc("POST /api/v1/webhooks/{id}/enable", s.setWebhookEnabled(true))
	mux.HandleFunc("POST /api/v1/webhooks/{id}/disable", s.setWebhookEnabled(false))
	mux.HandleFunc("GET /api/v1/webhooks/{id}/deliveries", s.listWebhookDeliveries)
	mux.HandleFunc("POST /api/v1/webhooks/{id}/deliveries/{delivery_id}/replay", s.replayWebhookDelivery)
}

func (s *Server) listWebhooks(w http.ResponseWriter, r *http.Request) {
	projectID, ok := requireProject(w, r)
	if !ok {
		return
	}
	items, err := s.service.Webhooks(r.Context(), currentActor(r), projectID)
	if err != nil {
		writeProblem(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) getWebhook(w http.ResponseWriter, r *http.Request) {
	projectID, ok := requireProject(w, r)
	if !ok {
		return
	}
	item, err := s.service.Webhook(r.Context(), currentActor(r), projectID, r.PathValue("id"))
	writeWebhook(w, http.StatusOK, item, item.Version, false, err)
}

func (s *Server) createWebhook(w http.ResponseWriter, r *http.Request) {
	projectID, ok := requireProject(w, r)
	if !ok {
		return
	}
	idem, ok := requireIdempotency(w, r)
	if !ok {
		return
	}
	var input app.CreateWebhookInput
	if err := decodeJSON(r, &input); err != nil {
		writeProblem(w, err)
		return
	}
	created, replayed, err := s.service.CreateWebhook(r.Context(), currentActor(r), projectID, idem, input, r.RemoteAddr)
	writeWebhook(w, http.StatusCreated, created, created.Version, replayed, err)
}

func (s *Server) setWebhookEnabled(enabled bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		projectID, version, idem, ok := mutationHeaders(w, r)
		if !ok {
			return
		}
		item, replayed, err := s.service.SetWebhookEnabled(r.Context(), currentActor(r), projectID, r.PathValue("id"), enabled, idem, version, r.RemoteAddr)
		writeWebhook(w, http.StatusOK, item, item.Version, replayed, err)
	}
}

func (s *Server) listWebhookDeliveries(w http.ResponseWriter, r *http.Request) {
	projectID, ok := requireProject(w, r)
	if !ok {
		return
	}
	params := r.URL.Query()
	limit, _ := strconv.Atoi(params.Get("limit"))
	page, err := s.service.WebhookDeliveries(r.Context(), currentActor(r), projectID, r.PathValue("id"), app.WebhookDeliveryQuery{
		Status: params.Get("status"), Cursor: params.Get("cursor"), Limit: limit,
	})
	if err != nil {
		writeProblem(w, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) replayWebhookDelivery(w http.ResponseWriter, r *http.Request) {
	projectID, ok := requireProject(w, r)
	if !ok {
		return
	}
	idem, ok := requireIdempotency(w, r)
	if !ok {
		return
	}
	item, replayed, err := s.service.ReplayWebhookDelivery(r.Context(), currentActor(r), projectID, r.PathValue("id"), r.PathValue("delivery_id"), idem, r.RemoteAddr)
	writeWebhook(w, http.StatusOK, item, 0, replayed, err)
}

func writeWebhook(w http.ResponseWriter, status int, value any, version int64, replayed bool, err error) {
	if err != nil {
		writeProblem(w, err)
		return
	}
	if version > 0 {
		w.Header().Set("ETag", strconv.FormatInt(version, 10))
	}
	if replayed {
		w.Header().Set("Idempotency-Replayed", "true")
	}
	writeJSON(w, status, value)
}
