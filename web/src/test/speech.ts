import { vi } from "vitest";

/** jsdom has no Web Speech API; this records what the runtime would say. */
export class FakeUtterance {
  text: string;
  voice: SpeechSynthesisVoice | null = null;
  pitch = 1;
  rate = 1;
  lang = "";
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

export function fakeVoice(name: string, lang = "en-US", localService = true): SpeechSynthesisVoice {
  const voice: SpeechSynthesisVoice = { voiceURI: `urn:voice:${name}`, name, lang, localService, default: false };
  return voice;
}

export function fakeSpeech(initialVoices: SpeechSynthesisVoice[] = []) {
  let voices = initialVoices;
  const spoken: FakeUtterance[] = [];
  const listeners = new Set<() => void>();
  const synth = {
    speak: vi.fn((utterance: FakeUtterance) => { spoken.push(utterance); }),
    cancel: vi.fn(),
    getVoices: vi.fn(() => voices),
    addEventListener: vi.fn((_type: string, listener: () => void) => { listeners.add(listener); }),
    removeEventListener: vi.fn((_type: string, listener: () => void) => { listeners.delete(listener); }),
  };
  return {
    synth,
    spoken,
    listeners,
    asSynth: () => synth as unknown as SpeechSynthesis,
    createUtterance: (text: string) => new FakeUtterance(text) as unknown as SpeechSynthesisUtterance,
    texts: () => spoken.map((utterance) => utterance.text),
    last: () => spoken.at(-1),
    /** Completes the utterance currently being spoken, as the browser would. */
    finish: () => spoken.at(-1)?.onend?.(),
    setVoices: (next: SpeechSynthesisVoice[]) => {
      voices = next;
      listeners.forEach((listener) => listener());
    },
  };
}

/** Installs the fake as the browser's speechSynthesis for components that use the default engine. */
export function installSpeech(voices: SpeechSynthesisVoice[] = [fakeVoice("Ava"), fakeVoice("Daniel", "en-GB")]) {
  const speech = fakeSpeech(voices);
  for (const target of [window, globalThis]) {
    Object.defineProperty(target, "speechSynthesis", { value: speech.synth, configurable: true, writable: true });
    Object.defineProperty(target, "SpeechSynthesisUtterance", { value: FakeUtterance, configurable: true, writable: true });
  }
  return {
    ...speech,
    restore: () => {
      for (const target of [window, globalThis] as Record<string, unknown>[]) {
        delete target.speechSynthesis;
        delete target.SpeechSynthesisUtterance;
      }
    },
  };
}
