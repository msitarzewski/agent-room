package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/msitarzewski/agent-room/internal/auth"
)

func voiceTestRequest(method, target string, body []byte) *http.Request {
	req := httptest.NewRequest(method, target, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	session := auth.Session{
		User: auth.User{ID: "human-voice-tester", DisplayName: "Voice Tester"},
	}
	return req.WithContext(context.WithValue(req.Context(), sessionKey, session))
}

func TestVoiceConfigAndSpeakDisabled(t *testing.T) {
	t.Parallel()
	server := New(nil, nil, nil, nil, nil, 1<<20, 1<<20, "https://agentroom.test", []string{"https://agentroom.test"}, nil, false)

	rec := httptest.NewRecorder()
	server.voiceConfig(rec, voiceTestRequest(http.MethodGet, "/api/v1/voice/config", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var cfg voiceConfigResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Enabled || len(cfg.Voices) != 0 || cfg.Format != "" {
		t.Fatalf("unexpected disabled config: %+v", cfg)
	}

	speakRec := httptest.NewRecorder()
	server.voiceSpeak(speakRec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"hello"}`)))
	if speakRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when disabled, got %d body=%s", speakRec.Code, speakRec.Body.String())
	}
}

func TestVoiceSpeakForwardsOpenAICompatibleRequestAndFormats(t *testing.T) {
	t.Parallel()
	var captured openAISpeechRequest
	var capturedAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedAuth = r.Header.Get("Authorization")
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
		}
		if err := json.Unmarshal(body, &captured); err != nil {
			t.Errorf("unmarshal body: %v", err)
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ID3-fake-mp3-bytes"))
	}))
	defer upstream.Close()

	server := New(nil, nil, nil, nil, nil, 1<<20, 1<<20, "https://agentroom.test", []string{"https://agentroom.test"}, nil, false)
	server.SetTTS(TTSConfig{
		URL:    upstream.URL,
		APIKey: "sk-unit-test",
		Model:  "gpt-4o-mini-tts",
		Format: "mp3",
		Client: upstream.Client(),
	})

	// Config endpoint never exposes API key or upstream URL.
	cfgRec := httptest.NewRecorder()
	server.voiceConfig(cfgRec, voiceTestRequest(http.MethodGet, "/api/v1/voice/config", nil))
	if cfgRec.Code != http.StatusOK {
		t.Fatalf("config status=%d", cfgRec.Code)
	}
	if strings.Contains(cfgRec.Body.String(), "sk-unit-test") || strings.Contains(cfgRec.Body.String(), upstream.URL) {
		t.Fatalf("config leaked secret or upstream URL: %s", cfgRec.Body.String())
	}
	var cfg voiceConfigResponse
	if err := json.Unmarshal(cfgRec.Body.Bytes(), &cfg); err != nil {
		t.Fatal(err)
	}
	if !cfg.Enabled || cfg.Format != "mp3" || len(cfg.Voices) != len(defaultTTSVoicePool) {
		t.Fatalf("unexpected config: %+v", cfg)
	}

	// Known fleet actor resolves deterministically.
	rec := httptest.NewRecorder()
	server.voiceSpeak(rec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"Wave 3 ready for review.","actor_id":"agent_claude","speed":1.05}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("speak status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Content-Type") != "audio/mpeg" || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected headers: %+v", rec.Header())
	}
	if rec.Body.String() != "ID3-fake-mp3-bytes" {
		t.Fatalf("unexpected audio body: %q", rec.Body.String())
	}
	if capturedAuth != "Bearer sk-unit-test" || captured.Model != "gpt-4o-mini-tts" || captured.Voice != "coral" || captured.ResponseFormat != "mp3" || captured.Speed != 1.05 {
		t.Fatalf("unexpected upstream request: auth=%q req=%+v", capturedAuth, captured)
	}

	// Custom voice map (e.g. Kokoro) + wav & opus formats + explicit voice override + unknown actor hash.
	for format, wantCT := range map[string]string{"wav": "audio/wav", "opus": "audio/ogg"} {
		server.SetTTS(TTSConfig{
			URL:    upstream.URL,
			Model:  "kokoro",
			Format: format,
			Voices: map[string]string{"agent_claude": "af_heart", "agent_codex": "am_michael", "default": "af_sky"},
			Client: upstream.Client(),
		})
		rec := httptest.NewRecorder()
		server.voiceSpeak(rec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"Testing custom voice.","actor_id":"agent_unknown"}`)))
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != wantCT {
			t.Fatalf("format=%s status=%d ct=%s", format, rec.Code, rec.Header().Get("Content-Type"))
		}
		if capturedAuth != "" {
			t.Fatalf("expected empty Authorization when no API key is configured, got %q", capturedAuth)
		}
		if captured.Voice != "af_heart" && captured.Voice != "am_michael" && captured.Voice != "af_sky" {
			t.Fatalf("unexpected hashed voice: %q", captured.Voice)
		}
		// System actor uses default.
		sysRec := httptest.NewRecorder()
		server.voiceSpeak(sysRec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"Ambient voice on.","actor_id":"system"}`)))
		if sysRec.Code != http.StatusOK || captured.Voice != "af_sky" {
			t.Fatalf("system actor voice=%q status=%d", captured.Voice, sysRec.Code)
		}
		// Explicit allowlisted override works.
		overrideRec := httptest.NewRecorder()
		server.voiceSpeak(overrideRec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"Hello","voice":"am_michael"}`)))
		if overrideRec.Code != http.StatusOK || captured.Voice != "am_michael" {
			t.Fatalf("override voice=%q status=%d", captured.Voice, overrideRec.Code)
		}
	}

	// Custom server-side pronunciations apply whole-word, case-insensitively, longest-first.
	server.SetTTS(TTSConfig{
		URL:    upstream.URL,
		Model:  "tts-1",
		Format: "mp3",
		Pronunciations: map[string]string{
			"Kubectl":  "Kube-control",
			"SQLite":   "Sequel-lite",
			"Open API": "Open A P I",
			"API":      "A P I",
		},
		Client: upstream.Client(),
	})
	pronRec := httptest.NewRecorder()
	server.voiceSpeak(pronRec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"Kubectl checked sqlite, Open API, and mykubectl.","actor_id":"agent_claude"}`)))
	if pronRec.Code != http.StatusOK {
		t.Fatalf("pronunciation speak status=%d body=%s", pronRec.Code, pronRec.Body.String())
	}
	wantInput := "Kube-control checked Sequel-lite, Open A P I, and mykubectl."
	if captured.Input != wantInput {
		t.Fatalf("captured.Input = %q, want %q", captured.Input, wantInput)
	}

	// Clearing TTS disables it again.
	server.SetTTS(TTSConfig{})
	if server.tts != nil {
		t.Fatal("expected SetTTS with empty URL to disable TTS")
	}
}

func TestVoiceSpeakValidationAndUpstreamGuards(t *testing.T) {
	t.Parallel()
	mode := "ok"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "error":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("upstream secret error"))
		case "redirect":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		case "html":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html>oops</html>"))
		case "empty":
			w.Header().Set("Content-Type", "audio/mpeg")
			w.WriteHeader(http.StatusOK)
		case "huge":
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write(bytes.Repeat([]byte("A"), maxTTSAudioBytes+16))
		default:
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write([]byte("audio-ok"))
		}
	}))
	defer upstream.Close()

	server := New(nil, nil, nil, nil, nil, 1<<20, 1<<20, "https://agentroom.test", []string{"https://agentroom.test"}, nil, false)
	server.SetTTS(TTSConfig{URL: upstream.URL})

	badPayloads := []string{
		`{}`,
		`{"text":"   "}`,
		`{"text":"` + strings.Repeat("x", maxTTSTextRunes+1) + `"}`,
		`{"text":"hi","actor_id":"` + strings.Repeat("a", 129) + `"}`,
		`{"text":"hi","speed":2.5}`,
		`{"text":"hi","voice":"unconfigured-voice"}`,
		`{"text":"hi","unknown_field":true}`,
	}
	for _, body := range badPayloads {
		rec := httptest.NewRecorder()
		server.voiceSpeak(rec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("payload %q expected 400, got %d (%s)", body, rec.Code, rec.Body.String())
		}
	}

	for _, badMode := range []string{"error", "redirect", "html", "empty", "huge"} {
		mode = badMode
		rec := httptest.NewRecorder()
		server.voiceSpeak(rec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"hello"}`)))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("mode=%s expected 502, got %d (%s)", badMode, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "upstream secret error") {
			t.Fatalf("mode=%s leaked upstream error text", badMode)
		}
	}

	// Rate limit triggers on 31st request for the same user.
	mode = "ok"
	rateServer := New(nil, nil, nil, nil, nil, 1<<20, 1<<20, "https://agentroom.test", []string{"https://agentroom.test"}, nil, false)
	rateServer.SetTTS(TTSConfig{URL: upstream.URL, Client: upstream.Client()})
	for i := 0; i < 30; i++ {
		rec := httptest.NewRecorder()
		rateServer.voiceSpeak(rec, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"hello"}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("request %d expected 200, got %d", i+1, rec.Code)
		}
	}
	limited := httptest.NewRecorder()
	rateServer.voiceSpeak(limited, voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"hello"}`)))
	if limited.Code != http.StatusTooManyRequests {
		t.Fatalf("31st request expected 429, got %d", limited.Code)
	}

	// Slow upstream stream returns 504 tts_timeout when deadline expires mid-body.
	slowDone := make(chan struct{})
	slowUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-slowDone:
		}
	}))
	defer func() {
		close(slowDone)
		slowUpstream.Close()
	}()
	timeoutServer := New(nil, nil, nil, nil, nil, 1<<20, 1<<20, "https://agentroom.test", []string{"https://agentroom.test"}, nil, false)
	timeoutServer.SetTTS(TTSConfig{URL: slowUpstream.URL, Client: slowUpstream.Client()})
	timeoutReq := voiceTestRequest(http.MethodPost, "/api/v1/voice/speak", []byte(`{"text":"slow stream"}`))
	reqCtx, cancel := context.WithTimeout(timeoutReq.Context(), 25*time.Millisecond)
	defer cancel()
	timeoutRec := httptest.NewRecorder()
	timeoutServer.voiceSpeak(timeoutRec, timeoutReq.WithContext(reqCtx))
	if timeoutRec.Code != http.StatusGatewayTimeout {
		t.Fatalf("slow stream expected 504, got %d (%s)", timeoutRec.Code, timeoutRec.Body.String())
	}
}
