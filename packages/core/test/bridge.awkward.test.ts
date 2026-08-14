import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge/bridge";
import { StubDialog } from "../src/dialog/stubDialog";
import { FakeStt } from "../src/fakes/fakeStt";
import { FakeLlm } from "../src/fakes/fakeLlm";
import { FakeTts } from "../src/fakes/fakeTts";
import { RecordingOutput } from "./helpers/recordingOutput";
import { waitUntil } from "./helpers/waitUntil";
import { emptyAudioStream } from "./helpers/audio";

describe("awkward cases", () => {
  it("does not trigger a spurious response during sustained silence", async () => {
    const stt = new FakeStt([{ text: "um", final: false }]); // one partial, then nothing ever again
    const llm = new FakeLlm({ chunks: ["reply"] });
    const tts = new FakeTts();
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output, options: { pauseThresholdMs: 50 } });

    await bridge.start(emptyAudioStream());
    await new Promise((resolve) => setTimeout(resolve, 300)); // several pause-thresholds worth of silence

    expect(llm.calls.length).toBe(0);
    expect(output.audioChunks.length).toBe(0);
    expect(bridge.getState()).toBe("listening");
  });

  it("resolves a simultaneous-start race without deadlock", async () => {
    const stt = new FakeStt([{ text: "hello", final: true }]);
    const llm = new FakeLlm({ chunks: ["Hi there."] });
    const tts = new FakeTts({ chunkCount: 2, delayMs: 10 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    await bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "thinking" || bridge.getState() === "speaking", { timeoutMs: 500 });
    bridge.interrupt();

    // if the race deadlocked, this would time out and fail the test
    await waitUntil(() => bridge.getState() === "listening" || bridge.getState() === "paused", { timeoutMs: 1000 });
    expect(["listening", "paused"]).toContain(bridge.getState());
  });

  it("surfaces a failed earcon instead of hanging when a provider errors mid-reply", async () => {
    const stt = new FakeStt([{ text: "hello", final: true }]);
    const llm = new FakeLlm({ chunks: ["Hi", " there"], errorAfterChunks: 2 });
    const tts = new FakeTts({ chunkCount: 3 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    await bridge.start(emptyAudioStream());
    await waitUntil(() => output.earcons.includes("failed"), { timeoutMs: 2000 });

    expect(output.earcons).toContain("failed");
    await waitUntil(() => bridge.getState() === "listening", { timeoutMs: 1000 });
  });
});
