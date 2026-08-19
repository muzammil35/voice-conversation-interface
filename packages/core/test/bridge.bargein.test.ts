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

  it("does NOT swallow a genuine one-word answer like 'yes' -- it still fires a fresh turn", async () => {
    // Regression test: a first attempt at the filler-swallowing behavior
    // below used a word-count heuristic instead of an exact filler-word
    // allowlist, and that trapped genuine one-word answers ("yes"/"no") in
    // "paused" forever with no feedback and no escape -- repeating the
    // answer just got swallowed again every time, since it was always under
    // the word-count floor. An exact allowlist doesn't have this failure
    // mode: "yes" isn't a filler word, so it reaches the fresh-turn fallback
    // exactly like any other real utterance.
    const stt = new FakeStt([
      { text: "do you want fries with that", final: true },
      { text: "yes", final: true, delayMs: 150 },
    ]);
    const llm = new FakeLlm({ chunks: ["Sure thing."] });
    const tts = new FakeTts({ chunkCount: 1, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => llm.calls.length === 2, { timeoutMs: 2000 });
    expect(llm.calls.length).toBe(2); // "yes" itself reached the LLM as a fresh turn
    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
  });

  it("swallows a low-signal utterance ('blaaah') after a pause instead of firing a fresh turn", async () => {
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "blaaah", final: true, delayMs: 150 },
    ]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts = new FakeTts({ chunkCount: 3, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => output.transcript.some((d) => d.speaker === "user" && d.text === "blaaah"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(bridge.getState()).toBe("paused"); // stayed paused, not treated as a new question
    expect(llm.calls.length).toBe(1);
  });

  it("auto-resumes even when no STT event ever arrives after a pause (real non-lexical noise Deepgram never transcribes)", async () => {
    // Regression test for a real bug found via live testing: barging in with
    // genuine non-lexical noise sometimes produces *no* transcript event at
    // all -- not even an interim one -- because the STT provider doesn't
    // recognize it as speech-like enough to transcribe anything. Since
    // resolvePause/isPureFiller only ever run in reaction to an event
    // arriving, the swallow-then-timeout mechanism alone can't help here --
    // the auto-resume timer must be armed directly on entering "paused"
    // (resolveInterrupt), independent of whether any utterance ever follows.
    // This FakeStt script has no event after the initial reply-triggering
    // one, ever -- simulating a live connection that just goes silent.
    const stt = new FakeStt([{ text: "tell me a story", final: true }]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts = new FakeTts({ chunkCount: 3, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({
      stt,
      tts,
      dialog: new StubDialog(llm),
      output,
      options: { pausedAutoResumeTimeoutMs: 50 },
    });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
    expect(llm.calls.length).toBe(1); // resumed on its own, never asked the LLM again
    const spoken = tts.calls.join(" ");
    expect(spoken).toContain("Second sentence here.");
    expect(spoken).toContain("Third sentence here.");
  });

  it("auto-resumes the interrupted reply after a filler-only utterance and a timeout, if nothing else is said", async () => {
    // Staying paused forever after swallowing filler was worse UX than just
    // continuing -- silence after noise usually means the user didn't
    // actually mean to interrupt. pausedAutoResumeTimeoutMs overridden short
    // here purely so the test doesn't need to wait out the 8000ms default.
    // "blaaah"'s delayMs (20ms) is deliberately well under the timeout
    // (150ms): the timer is now also armed the instant "paused" is entered
    // (not only on a filler swallow -- see resolveInterrupt), so "blaaah"
    // must arrive and reset it before that pause-entry firing would occur,
    // or this test would be asserting against the wrong timer.
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "blaaah", final: true, delayMs: 20 },
    ]);
    const llm = new FakeLlm({ chunks: ["First sentence here. Second sentence here. Third sentence here."] });
    const tts = new FakeTts({ chunkCount: 3, delayMs: 20 });
    const output = new RecordingOutput();
    const bridge = new Bridge({
      stt,
      tts,
      dialog: new StubDialog(llm),
      output,
      options: { pausedAutoResumeTimeoutMs: 150 },
    });

    void bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "speaking");
    bridge.interrupt();
    await waitUntil(() => bridge.getState() === "paused");

    await waitUntil(() => output.transcript.some((d) => d.speaker === "user" && d.text === "blaaah"));
    expect(bridge.getState()).toBe("paused"); // no immediate resume -- still within the timeout window

    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
    expect(llm.calls.length).toBe(1); // resumed on its own, never asked the LLM again
    const spoken = tts.calls.join(" ");
    expect(spoken).toContain("Second sentence here.");
    expect(spoken).toContain("Third sentence here.");
  });

  it("keeps the held remainder resumable after a low-signal utterance is swallowed", async () => {
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "um", final: true, delayMs: 150 },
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

    await waitUntil(() => output.transcript.some((d) => d.speaker === "user" && d.text === "um"));
    expect(bridge.getState()).toBe("paused"); // "um" didn't discard pendingResume

    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
    expect(llm.calls.length).toBe(1); // never re-asked, not even for "um"
    const spoken = tts.calls.join(" ");
    expect(spoken).toContain("Second sentence here.");
    expect(spoken).toContain("Third sentence here.");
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

  it("treats 'hold on' followed by a real question in the same breath as a fresh turn, not an indefinite pause", async () => {
    // Regression test for a real bug found via manual testing: phrase
    // matching used to check whether the utterance *contained* a phrase
    // like "hold on" anywhere, not whether the phrase *was* the utterance.
    // "hold on, what about iphones" contains "hold on" as a substring, so it
    // used to match pausePhrases and silently discard "what about iphones"
    // -- the bridge just sat in "paused" until the auto-resume timer fired
    // and replayed the *old* interrupted reply, ignoring the real question
    // entirely. A pause phrase should only resolve to "stay paused" when
    // it's essentially the whole utterance; real trailing content means the
    // user moved on and this should be a fresh turn instead.
    const stt = new FakeStt([
      { text: "tell me a story", final: true },
      { text: "hold on, what about iphones", final: true, delayMs: 150 },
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
    expect(llm.calls.length).toBe(2); // the real question reached the LLM as a fresh turn
    // FakeLlm.calls stores a reference to the same mutable history array on
    // every call, so it grows after the fact -- check containment, not the
    // tail, to avoid asserting against a later push.
    expect(llm.calls[1]).toContainEqual({ role: "user", content: "hold on, what about iphones" });
    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 2000 });
    expect(bridge.getState()).toBe("listening"); // did not get stuck waiting on the auto-resume timer
  });
});
