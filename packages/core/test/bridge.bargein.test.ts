import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge/bridge";
import { StubDialog } from "../src/dialog/stubDialog";
import { FakeStt } from "../src/fakes/fakeStt";
import { FakeLlm } from "../src/fakes/fakeLlm";
import { FakeTts } from "../src/fakes/fakeTts";
import type { TTS } from "../src/interfaces/tts";
import { RecordingOutput } from "./helpers/recordingOutput";
import { waitUntil } from "./helpers/waitUntil";
import { emptyAudioStream } from "./helpers/audio";

describe("barge-in", () => {
  it("stops TTS emission on the next chunk when interrupted, not after the current sentence finishes", async () => {
    const stt = new FakeStt([{ text: "tell me a story", final: true }]);
    const llm = new FakeLlm({ chunks: ["This is a very long sentence that keeps going and going."] });
    const tts = new FakeTts({ chunkCount: 6, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    await bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    await waitUntil(() => output.audioChunks.length >= 2);

    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    // let any already-in-flight chunk resolve; we must NOT keep draining the
    // rest of the 6-chunk sentence after that.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(tts.chunksYielded).toBeLessThan(6);
    expect(output.audioChunks.length).toBeLessThan(6);
  });

  it("does not report 'paused' until the audio loop has actually stopped emitting", async () => {
    // resolveInterrupt's dialog round trip (StubDialog answers
    // synchronously) is much faster than speakSentence noticing the abort,
    // which is gated on whatever TTS chunk read is already in flight. If
    // resolveInterrupt reported state before waiting for that, a trailing
    // chunk would land on the client right after it was told it's safe to
    // stop treating incoming audio as stale from the aborted turn.
    const stt = new FakeStt([{ text: "tell me a story", final: true }]);
    const llm = new FakeLlm({ chunks: ["This is a very long sentence that keeps going and going."] });
    const tts = new FakeTts({ chunkCount: 10, delayMs: 30 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    await bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    await waitUntil(() => output.audioChunks.length >= 2);

    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");
    const chunksAtPause = output.audioChunks.length;

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(output.audioChunks.length).toBe(chunksAtPause);
  });

  it("resumes the remaining text after pause + 'keep going', without regenerating the reply", async () => {
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "keep going", final: true, delayMs: 150 },
    ]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts = new FakeTts({ chunkCount: 3, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    // Not awaited: start() only resolves once the whole scripted STT stream
    // (including the delayed "keep going" utterance) is exhausted, and this
    // test needs to act while the stream is still live.
    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });

    expect(llm.calls.length).toBe(1); // resume replays known text, it never re-asks the LLM
    const spoken = tts.calls.join(" ");
    expect(spoken).toContain("Second sentence here.");
    expect(spoken).toContain("Third sentence here.");
  });

  it("stays paused on 'hold on' without touching the dialog/LLM, then resumes correctly afterward", async () => {
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "hold on", final: true, delayMs: 150 },
      { text: "keep going", final: true, delayMs: 150 },
    ]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts = new FakeTts({ chunkCount: 3, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    // "hold on" is recorded in the transcript like any utterance, but must
    // not resume, cancel, or start a fresh turn — the bridge just keeps
    // waiting in "paused" with the interrupted reply still held.
    await waitUntil(() => output.transcript.some((d) => d.speaker === "user" && d.text === "hold on"));
    expect(bridge.getState()).toBe("paused");
    expect(llm.calls.length).toBe(1);

    // "keep going" arrives next and should still resume the original,
    // untouched reply — proving "hold on" didn't consume or clear it.
    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
    expect(llm.calls.length).toBe(1); // never re-asked, not even for "hold on"
    const spoken = tts.calls.join(" ");
    expect(spoken).toContain("Second sentence here.");
    expect(spoken).toContain("Third sentence here.");
  });

  it("swallows 'stop' instead of asking the LLM when interrupt() arrives after the turn already fully finished", async () => {
    // Simulates generation/transport outrunning real-time playback (the
    // documented known-gap scenario): the whole turn completes and the
    // bridge returns to "listening" before a barge-in based on trailing
    // client-side buffered audio actually reaches interrupt(). Without
    // interruptedWithNothingToResume, "stop" here would fall through to
    // processNewTurn() and get answered as if it were a real question.
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "stop", final: true, delayMs: 100 },
    ]);
    const llm = new FakeLlm({ chunks: ["Short reply."] });
    const tts = new FakeTts({ chunkCount: 1, delayMs: 1 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "listening" && llm.calls.length === 1);

    bridge.interrupt(); // no active turn — a no-op state-wise
    expect(bridge.getState()).toBe("listening");

    await waitUntil(() => output.transcript.some((d) => d.speaker === "user" && d.text === "stop"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(llm.calls.length).toBe(1); // "stop" was swallowed, not sent as a fresh question
    expect(bridge.getState()).toBe("listening");
  });

  it("discards the held remainder on 'never mind', abandoning the old reply for good", async () => {
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "never mind", final: true, delayMs: 150 },
    ]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts = new FakeTts({ chunkCount: 3, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });

    expect(llm.calls.length).toBe(1); // cancel never re-asks the LLM
    const spoken = tts.calls.join(" ");
    expect(spoken).not.toContain("Second sentence here."); // remainder discarded, never spoken
    expect(spoken).not.toContain("Third sentence here.");
  });

  it("stays speaking long enough for a genuine mid-reply interrupt to be caught, even against a TTS provider that streams with no artificial delay", async () => {
    // Regression test for a real bug found via live testing (see CLAUDE.md):
    // real providers (e.g. ElevenLabs' flash model) stream bytes as fast as
    // they can generate+transmit them, far faster than the client actually
    // takes to play that audio out loud. Without pacing onAudioChunk
    // emission to real playback speed, the turn finishes and state flips
    // back to "listening" almost instantly, so a genuine barge-in always
    // lands after the bridge already considers the turn over -- every
    // interrupt() became a no-op, and the next utterance was always treated
    // as a fresh turn instead of reaching "paused". This TTS fake has no
    // delayMs at all (worse than any real provider); each chunk's byte
    // length alone represents ~150ms of audio, which paceForPlayback must
    // convert into an actual wait.
    const stt = new FakeStt([{ text: "tell me a story", final: true }]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts: TTS = {
      async *synthesizeStream() {
        yield new Uint8Array(4800); // 150ms @ 16kHz PCM16 mono, no delay before/after
      },
    };
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt(); // fired the instant speech starts, like a real VAD onset

    await waitUntil(() => bridge.getState() === "paused", { timeoutMs: 1000 });
    expect(bridge.getState()).toBe("paused"); // not "listening" -- the turn was still genuinely live
  });

  it("treats a non-resume utterance after interruption as a fresh turn, abandoning the old reply", async () => {
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "what's the weather like", final: true, delayMs: 150 },
    ]);
    const llm = new FakeLlm({ chunks: ["Once upon a time there was a story."] });
    const tts = new FakeTts({ chunkCount: 2, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => llm.calls.length === 2, { timeoutMs: 2000 });
    expect(llm.calls.length).toBe(2); // fresh turn re-engages the dialog/LLM
    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
  });
});
