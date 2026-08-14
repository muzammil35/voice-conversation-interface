import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge/bridge";
import { StubDialog } from "../src/dialog/stubDialog";
import { FakeStt } from "../src/fakes/fakeStt";
import { FakeLlm } from "../src/fakes/fakeLlm";
import { FakeTts } from "../src/fakes/fakeTts";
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
