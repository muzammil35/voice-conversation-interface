import type { TranscriptDelta } from "@voice-agent/core";

export interface TranscriptLine {
  id: number;
  speaker: "user" | "assistant";
  text: string;
  final: boolean;
}

export interface TranscriptState {
  lines: TranscriptLine[];
  userPartialIdx: number | null;
  assistantPartialIdx: number | null;
  nextId: number;
}

export function initialTranscriptState(): TranscriptState {
  return { lines: [], userPartialIdx: null, assistantPartialIdx: null, nextId: 0 };
}

/**
 * User deltas are STT interim results: each one is the full transcript
 * *so far* for the current utterance, replacing the previous partial
 * outright. Assistant deltas carry the complete text of one
 * TTS-synthesized sentence per `final: true` delta (see
 * `Bridge.speakSentence`), always pushed as a new, already-closed line —
 * which is what gives the transcript one line per sentence rather than one
 * line per whole reply. The wire protocol also allows `final: false`
 * assistant fragments meant to concatenate onto a running line (handled by
 * the `else` branch below), but useVoiceSession.ts deliberately never feeds
 * those into this reducer: they're raw LLM text, generated well before
 * TTS/playback confirms any of it was actually said, and showing them live
 * was the direct cause of a transcript/audio desync bug (see CLAUDE.md) —
 * so that branch stays here for protocol completeness, not because the
 * client currently exercises it for assistant deltas.
 */
export function applyTranscriptDelta(state: TranscriptState, delta: TranscriptDelta): TranscriptState {
  const lines = state.lines.slice();
  const isUser = delta.speaker === "user";
  const idx = isUser ? state.userPartialIdx : state.assistantPartialIdx;
  let nextId = state.nextId;

  if (idx === null) {
    lines.push({ id: nextId++, speaker: delta.speaker, text: delta.text, final: delta.final });
  } else if (isUser || delta.final) {
    lines[idx] = { ...lines[idx], text: delta.text, final: delta.final };
  } else {
    lines[idx] = { ...lines[idx], text: lines[idx].text + delta.text };
  }

  const newIdx = delta.final ? null : (idx === null ? lines.length - 1 : idx);
  return {
    lines,
    nextId,
    userPartialIdx: isUser ? newIdx : state.userPartialIdx,
    assistantPartialIdx: isUser ? state.assistantPartialIdx : newIdx,
  };
}
