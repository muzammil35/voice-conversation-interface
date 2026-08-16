import { config as loadDotenv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { LLM, STT, TTS } from "@voice-agent/core";
import { FakeLlm, FakeStt, FakeTts } from "@voice-agent/core";
import { DeepgramStt } from "./adapters/deepgramStt";
import { ClaudeLlm } from "./adapters/claudeLlm";
import { ElevenLabsTts } from "./adapters/elevenLabsTts";

// Resolved relative to this file, not process.cwd() — `dotenv/config`'s
// default (cwd-relative) lookup silently misses packages/server/.env
// whenever the process is started from a different directory (e.g. the
// repo root), which quietly falls back to fakes with no obvious cause.
const here = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(here, "../.env") });

const SYSTEM_PROMPT =
  "You are a helpful voice assistant having a spoken conversation. Keep replies " +
  "short and conversational — a sentence or two per turn, no lists or markdown, " +
  "since everything you say is read aloud.";

/**
 * Picks real provider adapters when their API key is configured, falling
 * back to the scripted fakes otherwise. This is what makes "run once with
 * a real provider, once with the silent fake" (the pluggable-swap success
 * criterion) a config change, not a code change: every call site depends
 * only on the STT/LLM/TTS interfaces from `@voice-agent/core`.
 */
export function createPipeline(): { stt: STT; llm: LLM; tts: TTS } {
  const stt = process.env.DEEPGRAM_API_KEY
    ? new DeepgramStt(process.env.DEEPGRAM_API_KEY)
    : fallback("DEEPGRAM_API_KEY", () => new FakeStt([{ text: "hello there", final: true }]));

  const llm = process.env.ANTHROPIC_API_KEY
    ? new ClaudeLlm(process.env.ANTHROPIC_API_KEY, SYSTEM_PROMPT)
    : fallback(
        "ANTHROPIC_API_KEY",
        () => new FakeLlm({ chunks: ["This is a stubbed reply because no ANTHROPIC_API_KEY is set."] }),
      );

  const tts = process.env.ELEVENLABS_API_KEY
    ? new ElevenLabsTts(process.env.ELEVENLABS_API_KEY, process.env.ELEVENLABS_VOICE_ID)
    : fallback("ELEVENLABS_API_KEY", () => new FakeTts({ chunkCount: 4, delayMs: 60 }));

  return { stt, llm, tts };
}

function fallback<T>(envVar: string, make: () => T): T {
  console.warn(`[config] ${envVar} not set — using fake provider. See README for setup.`);
  return make();
}
