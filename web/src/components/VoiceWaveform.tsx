import { useEffect, useRef, type CSSProperties } from "react";
import { useVoice } from "../voice/VoiceContext";
import { agentHue } from "../voice/voiceEngine";

interface VoiceWaveformProps {
  bars?: number;
  compact?: boolean;
  variant?: "compact" | "stage" | "hero";
  className?: string;
}

const HEIGHT = 48;
const HERO_HEIGHT = 92;
const COMPACT_HEIGHT = 18;

/**
 * Live audio waveform synced to Web Audio AnalyserNode FFT bins when neural
 * TTS plays, with a gentle breathing wave while listening and static fallback
 * under prefers-reduced-motion.
 */
export function VoiceWaveform({ bars = 32, compact = false, variant, className }: VoiceWaveformProps) {
  const voice = useVoice();
  const rectsRef = useRef<Array<SVGRectElement | null>>([]);
  const speaking = voice.speaking;
  const active = Boolean(speaking);
  const listening = voice.enabled;
  const mode = variant ?? (compact ? "compact" : "stage");
  const isCompact = mode === "compact";
  const isHero = mode === "hero";
  const height = isCompact ? COMPACT_HEIGHT : isHero ? HERO_HEIGHT : HEIGHT;
  const barWidth = isCompact ? 2.5 : isHero ? 5 : 4;
  const gap = isCompact ? 2 : isHero ? 4 : 3.5;
  const width = bars * barWidth + Math.max(0, bars - 1) * gap;

  useEffect(() => {
    const paint = () => {
      const levels = voice.getAudioLevels(bars);
      for (let i = 0; i < bars; i += 1) {
        const rect = rectsRef.current[i];
        if (!rect) continue;
        const level = levels[i] ?? 0.08;
        const h = Math.max(isCompact ? 3 : isHero ? 6 : 4, Math.round(level * height));
        const y = isCompact ? height - h : Math.round((height - h) / 2);
        rect.setAttribute("y", String(y));
        rect.setAttribute("height", String(h));
        rect.setAttribute("opacity", active ? String(0.5 + level * 0.5) : listening ? "0.55" : "0.28");
      }
    };

    paint();
    if (!active && !listening) return;
    const reduced = typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      return;
    }

    let frame = 0;
    const loop = () => {
      paint();
      frame = window.requestAnimationFrame(loop);
    };
    frame = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(frame);
  }, [voice, bars, active, listening, isCompact, isHero, height]);

  const style: CSSProperties | undefined = speaking
    ? ({ "--waveform-hue": String(agentHue(speaking.actorId)) } as CSSProperties)
    : undefined;

  const classes = [
    "voice-waveform",
    `voice-waveform--${mode}`,
    active ? "is-speaking" : listening ? "is-listening" : "is-muted",
    className ?? "",
  ].filter(Boolean).join(" ");

  return (
    <svg
      className={classes}
      style={style}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio={isCompact ? "xMidYMid meet" : "none"}
      aria-hidden="true"
    >
      {Array.from({ length: bars }, (_, index) => {
        const x = index * (barWidth + gap);
        const h = isCompact ? 4 : isHero ? 8 : 6;
        const y = isCompact ? height - h : Math.round((height - h) / 2);
        return (
          <rect
            key={index}
            ref={(el) => { rectsRef.current[index] = el; }}
            x={x}
            y={y}
            width={barWidth}
            height={h}
            rx={barWidth / 2}
          />
        );
      })}
    </svg>
  );
}
