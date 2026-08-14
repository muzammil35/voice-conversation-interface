import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge/bridge";
import { StubDialog } from "../src/dialog/stubDialog";
import type { Dialog } from "../src/dialog/dialog";
import type { FromBridge, ToBridge } from "../src/dialog/protocol";
import { FakeStt } from "../src/fakes/fakeStt";
import { FakeLlm } from "../src/fakes/fakeLlm";
import { FakeTts } from "../src/fakes/fakeTts";
import { RecordingOutput } from "./helpers/recordingOutput";
import { waitUntil } from "./helpers/waitUntil";
import { emptyAudioStream } from "./helpers/audio";

/** Wraps a Dialog and records every message it receives, to inspect the
 * bridge's endpointing decisions without changing StubDialog's behavior --
 * doubles as a demonstration that the dialog side is decoratable/swappable. */
class RecordingDialog implements Dialog {
  received: FromBridge[] = [];
  constructor(private inner: Dialog) {}
  async *handle(msg: FromBridge): AsyncIterable<ToBridge> {
    this.received.push(msg);
    yield* this.inner.handle(msg);
  }
}

describe("endpointing", () => {
  it("waits through a mid-utterance pause and only responds once the STT finalizes", async () => {
    const stt = new FakeStt([
      { text: "what is", final: false },
      { text: "what is the", final: false, delayMs: 250 }, // gap longer than pauseThresholdMs
      { text: "what is the weather", final: true, delayMs: 50 }, // gap shorter, same utterance continues
    ]);
    const llm = new FakeLlm({ chunks: ["It's sunny."] });
    const tts = new FakeTts({ chunkCount: 1, delayMs: 5 });
    const output = new RecordingOutput();
    const dialog = new RecordingDialog(new StubDialog(llm));
    const bridge = new Bridge({ stt, tts, dialog, output, options: { pauseThresholdMs: 100 } });

    await bridge.start(emptyAudioStream());
    await waitUntil(() => dialog.received.some((m) => m.type === "utterance"), { timeoutMs: 2000 });

    const types = dialog.received.map((m) => m.type);
    expect(types).toContain("pause_detected");
    expect(types.indexOf("pause_detected")).toBeLessThan(types.indexOf("utterance"));

    const utteranceMsgs = dialog.received.filter((m) => m.type === "utterance") as Extract<
      FromBridge,
      { type: "utterance" }
    >[];
    expect(utteranceMsgs).toHaveLength(1);
    expect(utteranceMsgs[0].text).toBe("what is the weather");
    expect(llm.calls.length).toBe(1); // responded exactly once, after the true final -- never cut the user off mid-pause
  });
});
