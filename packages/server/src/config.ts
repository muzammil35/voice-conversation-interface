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
 * Picks a provider adapter per pipeline stage from an explicit
 * `*_PROVIDER` env var (e.g. `STT_PROVIDER=deepgram`), falling back to
 * auto-detecting from API-key presence when that var is unset, and to the
 * scripted fake when neither is set. This is what makes swapping a
 * provider — real-for-fake, or (once a second real adapter exists for a
 * stage) real-for-real — a config change, not a code change: every call
 * site depends only on the STT/LLM/TTS interfaces from `@voice-agent/core`,
 * never on which adapter class was picked here.
 */
export function createPipeline(): { stt: STT; llm: LLM; tts: TTS } {
  return {
    stt: resolveStt(),
    llm: resolveLlm(),
    tts: resolveTts(),
  };
}

function resolveStt(): STT {
  const provider = resolveProviderName("STT_PROVIDER", ["deepgram", "fake"], process.env.DEEPGRAM_API_KEY ? "deepgram" : "fake");
  if (provider === "deepgram") {
    return new DeepgramStt(requireKey("DEEPGRAM_API_KEY", "STT_PROVIDER=deepgram"));
  }
  warnFake("STT_PROVIDER", "deepgram");
  return new FakeStt([{ text: "hello there", final: true }]);
}

function resolveLlm(): LLM {
  const provider = resolveProviderName("LLM_PROVIDER", ["claude", "fake"], process.env.ANTHROPIC_API_KEY ? "claude" : "fake");
  if (provider === "claude") {
    return new ClaudeLlm(requireKey("ANTHROPIC_API_KEY", "LLM_PROVIDER=claude"), SYSTEM_PROMPT);
  }
  warnFake("LLM_PROVIDER", "claude");
  return new FakeLlm({ chunks: ["This is a stubbed reply because no LLM provider is configured."] });
}

function resolveTts(): TTS {
  const provider = resolveProviderName("TTS_PROVIDER", ["elevenlabs", "fake"], process.env.ELEVENLABS_API_KEY ? "elevenlabs" : "fake");
  if (provider === "elevenlabs") {
    return new ElevenLabsTts(requireKey("ELEVENLABS_API_KEY", "TTS_PROVIDER=elevenlabs"), process.env.ELEVENLABS_VOICE_ID);
  }
  warnFake("TTS_PROVIDER", "elevenlabs");
  return new FakeTts({ chunkCount: 4, delayMs: 60 });
}

/**
 * Reads a `*_PROVIDER` env var and validates it against the stage's known
 * provider names. Unset falls back to `autoDetected` (key-presence
 * auto-detection), preserving the old zero-config behavior for anyone who
 * only ever sets API keys and never touches `*_PROVIDER`.
 */
function resolveProviderName<T extends string>(envVar: string, valid: readonly T[], autoDetected: T): T {
  const raw = process.env[envVar];
  if (!raw) return autoDetected;
  if (!(valid as readonly string[]).includes(raw)) {
    throw new Error(`${envVar}="${raw}" is not one of: ${valid.join(", ")}`);
  }
  return raw as T;
}

function requireKey(envVar: string, requestedBy: string): string {
  const key = process.env[envVar];
  if (!key) {
    throw new Error(`${requestedBy} requires ${envVar} to be set.`);
  }
  return key;
}

function warnFake(providerVar: string, realProviderName: string): void {
  console.warn(
    `[config] using fake provider for ${providerVar} — set ${providerVar}=${realProviderName} ` +
      `and its API key to use the real one. See README for setup.`,
  );
}
