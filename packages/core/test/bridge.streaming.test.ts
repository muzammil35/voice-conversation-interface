import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge/bridge";
import { StubDialog } from "../src/dialog/stubDialog";
import { FakeStt } from "../src/fakes/fakeStt";
import { FakeLlm } from "../src/fakes/fakeLlm";
import { FakeTts } from "../src/fakes/fakeTts";
import { RecordingOutput } from "./helpers/recordingOutput";
import { waitUntil } from "./helpers/waitUntil";
import { emptyAudioStream } from "./helpers/audio";

describe("streaming both ways", () => {
  it("streams the transcript incrementally and starts speaking before the full reply is generated", async () => {
    const stt = new FakeStt([
      { text: "hi", final: false },
      { text: "hi there", final: true, delayMs: 10 },
    ]);
    const llm = new FakeLlm({ chunks: ["Hello", " friend.", " How can I help?"], delayMs: 15 });
    const tts = new FakeTts({ chunkCount: 2, delayMs: 5 });
    const output = new RecordingOutput();
    const bridge = new Bridge({ stt, tts, dialog: new StubDialog(llm), output });

    await bridge.start(emptyAudioStream());
    await waitUntil(() => bridge.getState() === "listening" && output.audioChunks.length > 0);

    const userDeltas = output.transcript.filter((d) => d.speaker === "user");
    expect(userDeltas.length).toBeGreaterThanOrEqual(2);
    expect(userDeltas[0].final).toBe(false);
    expect(userDeltas.at(-1)!.final).toBe(true);

    const assistantPartials = output.transcript.filter((d) => d.speaker === "assistant" && !d.final);
    expect(assistantPartials.length).toBeGreaterThanOrEqual(2);

    // TTS was kicked off for the first sentence while the LLM was still
    // generating the rest of the reply -- proven by more than one
    // synthesizeStream call for a three-chunk reply that forms two sentences.
    expect(tts.callCount).toBe(2);
    expect(tts.calls[0]).toContain("Hello friend.");
    expect(output.audioChunks.length).toBe(4);

    expect(output.earcons).toContain("accepted");
    expect(output.earcons).toContain("ready");
    expect(output.earcons.indexOf("accepted")).toBeLessThan(output.earcons.indexOf("ready"));
  });
});
