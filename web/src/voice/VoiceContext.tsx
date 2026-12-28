import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, ApiError } from "../api/client";
import type { PortfolioActivityItem, StreamMessage } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { STREAM_EVENT } from "../stream/StreamContext";
import {
  activityFromStream,
  VoiceEngine,
  type VoiceEnginePreference,
  type VoiceMode,
  type VoiceScope,
  type VoiceSnapshot,
} from "./voiceEngine";

export const VOICE_POLL_INTERVAL = 15_000;
export const VOICE_CONFIG_RETRY_DELAYS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;

interface VoiceContextValue extends VoiceSnapshot {
  setEnabled: (enabled: boolean) => void;
  setMode: (mode: VoiceMode) => void;
  setScope: (scope: VoiceScope) => void;
  setEnginePreference: (preference: VoiceEnginePreference) => void;
  setVoiceOverride: (actorId: string, voiceURI: string | null) => void;
  setServerVoiceOverride: (actorId: string, voice: string | null) => void;
  speakNow: (item: PortfolioActivityItem) => boolean;
  testVoice: (actorId: string) => boolean;
  unlockAudio: () => void;
  getAudioLevels: (bars: number) => number[];
  skip: () => void;
  stop: () => void;
}

const VoiceContext = createContext<VoiceContextValue | null>(null);

export function VoiceProvider({ children }: { children: ReactNode }) {
  const { projectId, projects, session } = useAuth();
  const [engine] = useState(
    () =>
      new VoiceEngine({
        speakRemote: (input, signal) =>
          api.speakVoice({ text: input.text, actor_id: input.actorId, voice: input.voice, speed: input.speed }, signal),
      }),
  );
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  const selfActorId = session?.user.id ?? null;
  const { enabled, scope } = snapshot;
  const retryConfig = useRef<(() => void) | null>(null);

  useEffect(() => {
    engine.attach();
    return engine.detach;
  }, [engine]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let attempt = 0;
    const loadConfig = () => {
      retryConfig.current = null;
      void api.voiceConfig(controller.signal)
        .then((config) => {
          if (controller.signal.aborted) return;
          engine.setServerConfig(config);
        })
        .catch((caught) => {
          if (controller.signal.aborted) return;
          // Retry network failures, timeouts, rate limits and server errors only.
          if (caught instanceof ApiError && caught.status < 500 && ![408, 429].includes(caught.status)) {
            return;
          }
          const delay = VOICE_CONFIG_RETRY_DELAYS[Math.min(attempt, VOICE_CONFIG_RETRY_DELAYS.length - 1)]!;
          attempt += 1;
          timer = window.setTimeout(loadConfig, delay);
          retryConfig.current = () => {
            window.clearTimeout(timer);
            attempt = 0;
            loadConfig();
          };
        });
    };
    loadConfig();
    return () => {
      controller.abort();
      retryConfig.current = null;
      window.clearTimeout(timer);
    };
  }, [engine]);

  useEffect(() => {
    if (enabled) retryConfig.current?.();
  }, [enabled]);

  // Live frames cover the active project immediately while listening.
  useEffect(() => {
    if (!enabled) return;
    const names = new Map(projects.map((project) => [project.id, project.name]));
    const receive = (event: Event) => {
      const message = (event as CustomEvent<StreamMessage>).detail;
      if (!message?.project_id) return;
      const item = activityFromStream(message, names.get(message.project_id) ?? message.project_id);
      if (item) engine.enqueue(item, { activeProjectId: projectId, selfActorId });
    };
    window.addEventListener(STREAM_EVENT, receive);
    return () => window.removeEventListener(STREAM_EVENT, receive);
  }, [engine, enabled, projects, projectId, selfActorId]);

  // The portfolio feed covers other projects and stream gaps; it runs only while listening.
  // Its first page primes the engine, so stream replay and recent history are never read out.
  useEffect(() => {
    if (!enabled) return;
    engine.beginPriming();
    const controller = new AbortController();
    let timer: number | undefined;
    let primed = false;
    const poll = async () => {
      try {
        const page = await api.portfolioActivity("24h", 20, controller.signal, scope === "project" ? projectId ?? undefined : undefined);
        if (controller.signal.aborted) return;
        const oldestFirst = [...page.items].reverse();
        if (primed) oldestFirst.forEach((item) => engine.enqueue(item, { activeProjectId: projectId, selfActorId }));
        else engine.prime(oldestFirst);
        primed = true;
      } catch {
        // An unavailable feed only delays ambient narration; the next poll retries.
      }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), VOICE_POLL_INTERVAL);
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [engine, enabled, scope, projectId, selfActorId]);

  const value = useMemo<VoiceContextValue>(() => ({
    ...snapshot,
    setEnabled: engine.setEnabled,
    setMode: engine.setMode,
    setScope: (next) => engine.setScope(next, projectId),
    setEnginePreference: engine.setEnginePreference,
    setVoiceOverride: engine.setVoiceOverride,
    setServerVoiceOverride: engine.setServerVoiceOverride,
    speakNow: (item) => engine.speakNow(item, { activeProjectId: projectId }),
    testVoice: engine.testVoice,
    unlockAudio: engine.unlockAudio,
    getAudioLevels: engine.getAudioLevels,
    skip: engine.skip,
    stop: engine.stop,
  }), [snapshot, engine, projectId]);
  return <VoiceContext.Provider value={value}>{children}</VoiceContext.Provider>;
}

export function useVoice(): VoiceContextValue {
  const value = useContext(VoiceContext);
  if (!value) throw new Error("useVoice must be used inside VoiceProvider");
  return value;
}
