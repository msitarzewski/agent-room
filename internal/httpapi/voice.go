package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"hash/fnv"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxTTSTextRunes  = 500
	maxTTSAudioBytes = 2 << 20
	ttsUpstreamWait  = 45 * time.Second
)

var (
	defaultTTSVoicePool = []string{"coral", "ash", "nova", "sage", "alloy", "echo"}
	defaultTTSFleetMap  = map[string]string{
		"agent_claude":      "coral",
		"agent_codex":       "ash",
		"agent_antigravity": "nova",
		"agent_pip":         "sage",
		"agent_copilot":     "echo",
		"agent_opencode":    "alloy",
		"system":            "alloy",
	}
)

// TTSConfig configures an optional server-side OpenAI-compatible /v1/audio/speech
// text-to-speech backend (such as local Kokoro-FastAPI, Piper, or OpenAI TTS).
type TTSConfig struct {
	URL            string
	APIKey         string
	Model          string
	Voices         map[string]string
	Pronunciations map[string]string
	Format         string
	Client         *http.Client
}

type ttsBackend struct {
	url             string
	apiKey          string
	model           string
	format          string
	contentType     string
	actorVoices     map[string]string
	voicePool       []string
	allowed         map[string]struct{}
	pronunciationRE *regexp.Regexp
	pronunciations  map[string]string
	client          *http.Client
}

type voiceConfigResponse struct {
	Enabled bool     `json:"enabled"`
	Voices  []string `json:"voices"`
	Format  string   `json:"format"`
}

type voiceSpeakRequest struct {
	Text    string  `json:"text"`
	ActorID string  `json:"actor_id,omitempty"`
	Voice   string  `json:"voice,omitempty"`
	Speed   float64 `json:"speed,omitempty"`
}

type openAISpeechRequest struct {
	Model          string  `json:"model"`
	Input          string  `json:"input"`
	Voice          string  `json:"voice"`
	ResponseFormat string  `json:"response_format"`
	Speed          float64 `json:"speed,omitempty"`
}

// SetTTS enables or disables the optional server-side neural TTS adapter.
func (s *Server) SetTTS(cfg TTSConfig) {
	url := strings.TrimSpace(cfg.URL)
	if url == "" {
		s.tts = nil
		return
	}
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = "tts-1"
	}
	format := strings.ToLower(strings.TrimSpace(cfg.Format))
	if format != "wav" && format != "opus" {
		format = "mp3"
	}
	contentType := "audio/mpeg"
	switch format {
	case "wav":
		contentType = "audio/wav"
	case "opus":
		contentType = "audio/ogg"
	}
	actorVoices := make(map[string]string)
	allowed := make(map[string]struct{})
	var voicePool []string
	if len(cfg.Voices) > 0 {
		for actor, voice := range cfg.Voices {
			key := strings.ToLower(strings.TrimSpace(actor))
			val := strings.TrimSpace(voice)
			if key == "" || val == "" {
				continue
			}
			actorVoices[key] = val
			if _, seen := allowed[val]; !seen {
				allowed[val] = struct{}{}
				voicePool = append(voicePool, val)
			}
		}
		sort.Strings(voicePool)
	}
	if len(voicePool) == 0 {
		for actor, voice := range defaultTTSFleetMap {
			actorVoices[actor] = voice
		}
		voicePool = append([]string(nil), defaultTTSVoicePool...)
		for _, voice := range voicePool {
			allowed[voice] = struct{}{}
		}
	}
	client := cfg.Client
	if client == nil {
		client = &http.Client{
			Timeout: ttsUpstreamWait,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	pronunciationRE, pronunciations := compilePronunciations(cfg.Pronunciations)
	s.tts = &ttsBackend{
		url:             url,
		apiKey:          strings.TrimSpace(cfg.APIKey),
		model:           model,
		format:          format,
		contentType:     contentType,
		actorVoices:     actorVoices,
		voicePool:       voicePool,
		allowed:         allowed,
		pronunciationRE: pronunciationRE,
		pronunciations:  pronunciations,
		client:          client,
	}
}

func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func compilePronunciations(entries map[string]string) (*regexp.Regexp, map[string]string) {
	if len(entries) == 0 {
		return nil, nil
	}
	type pair struct {
		term   string
		spoken string
	}
	pairs := make([]pair, 0, len(entries))
	lookup := make(map[string]string, len(entries))
	for rawTerm, rawSpoken := range entries {
		term := strings.TrimSpace(rawTerm)
		spoken := strings.TrimSpace(rawSpoken)
		if term == "" || spoken == "" {
			continue
		}
		key := strings.ToLower(term)
		if _, exists := lookup[key]; exists {
			continue
		}
		lookup[key] = spoken
		pairs = append(pairs, pair{term: term, spoken: spoken})
	}
	if len(pairs) == 0 {
		return nil, nil
	}
	sort.Slice(pairs, func(i, j int) bool {
		if len(pairs[i].term) != len(pairs[j].term) {
			return len(pairs[i].term) > len(pairs[j].term)
		}
		return pairs[i].term < pairs[j].term
	})
	parts := make([]string, 0, len(pairs))
	for _, item := range pairs {
		first, _ := utf8.DecodeRuneInString(item.term)
		last, _ := utf8.DecodeLastRuneInString(item.term)
		var part strings.Builder
		if isWordRune(first) {
			part.WriteString(`\b`)
		}
		part.WriteString(regexp.QuoteMeta(item.term))
		if isWordRune(last) {
			part.WriteString(`\b`)
		}
		parts = append(parts, part.String())
	}
	re, err := regexp.Compile("(?i)(?:" + strings.Join(parts, "|") + ")")
	if err != nil {
		return nil, nil
	}
	return re, lookup
}

func (b *ttsBackend) applyPronunciations(text string) string {
	if b.pronunciationRE == nil {
		return text
	}
	return b.pronunciationRE.ReplaceAllStringFunc(text, func(matched string) string {
		if spoken, ok := b.pronunciations[strings.ToLower(matched)]; ok {
			return spoken
		}
		return matched
	})
}

func (b *ttsBackend) resolveVoice(actorID, requested string) (string, bool) {
	if requested != "" {
		if _, ok := b.allowed[requested]; !ok {
			return "", false
		}
		return requested, true
	}
	key := strings.ToLower(strings.TrimSpace(actorID))
	if voice, ok := b.actorVoices[key]; ok {
		return voice, true
	}
	if key == "" || key == "system" {
		if voice, ok := b.actorVoices["default"]; ok {
			return voice, true
		}
		return b.voicePool[0], true
	}
	hasher := fnv.New32a()
	_, _ = hasher.Write([]byte(key))
	return b.voicePool[int(hasher.Sum32())%len(b.voicePool)], true
}

func (s *Server) voiceConfig(w http.ResponseWriter, _ *http.Request) {
	if s.tts == nil {
		writeJSON(w, http.StatusOK, voiceConfigResponse{Enabled: false, Voices: []string{}, Format: ""})
		return
	}
	writeJSON(w, http.StatusOK, voiceConfigResponse{
		Enabled: true,
		Voices:  append([]string(nil), s.tts.voicePool...),
		Format:  s.tts.format,
	})
}

func (s *Server) voiceSpeak(w http.ResponseWriter, r *http.Request) {
	if s.tts == nil {
		writeProblemStatus(w, http.StatusServiceUnavailable, "tts_unavailable", "Server text-to-speech is not configured")
		return
	}
	session := currentSession(r)
	if !s.limits.allow("tts:"+session.User.ID, 30, time.Minute) {
		writeProblemStatus(w, http.StatusTooManyRequests, "rate_limited", "Voice synthesis rate limit exceeded")
		return
	}
	var input voiceSpeakRequest
	if err := decodeJSON(r, &input); err != nil {
		writeProblemStatus(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	text := strings.TrimSpace(input.Text)
	if text == "" || utf8.RuneCountInString(text) > maxTTSTextRunes || strings.ContainsRune(text, 0) {
		writeProblemStatus(w, http.StatusBadRequest, "invalid_request", "text must be between 1 and 500 characters")
		return
	}
	if len(input.ActorID) > 128 || strings.ContainsRune(input.ActorID, 0) {
		writeProblemStatus(w, http.StatusBadRequest, "invalid_request", "actor_id is invalid")
		return
	}
	if input.Speed != 0 && (input.Speed < 0.75 || input.Speed > 1.5) {
		writeProblemStatus(w, http.StatusBadRequest, "invalid_request", "speed must be between 0.75 and 1.5")
		return
	}
	voice, ok := s.tts.resolveVoice(input.ActorID, strings.TrimSpace(input.Voice))
	if !ok {
		writeProblemStatus(w, http.StatusBadRequest, "invalid_voice", "requested voice is not configured")
		return
	}
	spokenText := s.tts.applyPronunciations(text)
	payload, err := json.Marshal(openAISpeechRequest{
		Model:          s.tts.model,
		Input:          spokenText,
		Voice:          voice,
		ResponseFormat: s.tts.format,
		Speed:          input.Speed,
	})
	if err != nil {
		writeProblemStatus(w, http.StatusInternalServerError, "internal_error", "Unable to encode speech request")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), ttsUpstreamWait)
	defer cancel()
	upstreamReq, err := http.NewRequestWithContext(ctx, http.MethodPost, s.tts.url, bytes.NewReader(payload))
	if err != nil {
		writeProblemStatus(w, http.StatusBadGateway, "tts_upstream_error", "Unable to reach text-to-speech provider")
		return
	}
	upstreamReq.Header.Set("Content-Type", "application/json")
	upstreamReq.Header.Set("Accept", s.tts.contentType+", audio/*, application/octet-stream")
	if s.tts.apiKey != "" {
		upstreamReq.Header.Set("Authorization", "Bearer "+s.tts.apiKey)
	}
	resp, err := s.tts.client.Do(upstreamReq)
	if err != nil {
		if errors.Is(r.Context().Err(), context.Canceled) {
			return
		}
		writeProblemStatus(w, http.StatusBadGateway, "tts_upstream_error", "Text-to-speech provider request failed")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		writeProblemStatus(w, http.StatusBadGateway, "tts_upstream_error", "Text-to-speech provider returned an error")
		return
	}
	mediaType := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if mediaType != "" && !strings.HasPrefix(mediaType, "audio/") && !strings.HasPrefix(mediaType, "application/octet-stream") {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		writeProblemStatus(w, http.StatusBadGateway, "tts_upstream_error", "Text-to-speech provider returned non-audio content")
		return
	}
	audio, err := io.ReadAll(io.LimitReader(resp.Body, maxTTSAudioBytes+1))
	if err != nil {
		if errors.Is(r.Context().Err(), context.Canceled) {
			return
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			writeProblemStatus(w, http.StatusGatewayTimeout, "tts_timeout", "Text-to-speech provider timed out")
			return
		}
		writeProblemStatus(w, http.StatusBadGateway, "tts_upstream_error", "Text-to-speech provider stream failed")
		return
	}
	if len(audio) == 0 || len(audio) > maxTTSAudioBytes {
		writeProblemStatus(w, http.StatusBadGateway, "tts_upstream_error", "Text-to-speech provider returned an invalid audio payload")
		return
	}
	w.Header().Set("Content-Type", s.tts.contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(audio)
}
