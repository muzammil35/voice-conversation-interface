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
 * outright. Assistant deltas are the opposite while streaming
 * (`final: false`): small LLM fragments meant to be concatenated onto the
 * running line. An assistant `final: true` delta carries the complete
 * sentence text (see Bridge.speakSentence), so it replaces rather than
 * appends, and closes that line — the next fragment starts a new one,
 * which is what gives the transcript one line per TTS-synthesized
 * sentence rather than one line per whole reply.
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
