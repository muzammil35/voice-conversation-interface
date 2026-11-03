// Streaming playback with a sample-accurate hard stop: the main thread
// pushes Float32 chunks (already decoded from incoming PCM16) as they
// arrive over the WebSocket, and process() drains them into the output
// one sample at a time. "flush" clears the queue synchronously, so the
// very next render quantum — 128 samples, worst case 8ms at the 16kHz
// context rate (audio/constants.ts) — goes silent.
// That's what actually delivers the barge-in "no audio tail" guarantee;
// everything upstream (WS -> bridge -> here) only needs to stop *sending*
// audio, not stop it in time, because this is where playback truly ends.

class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.readOffset = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "push") {
        // seq lets the main thread know exactly which chunks have been
        // *rendered to the speaker* (via the "played" ack below), as opposed
        // to merely received/queued — that distinction is what the
        // transcript reveal logic in useVoiceSession.ts is built on.
        this.queue.push({ seq: msg.seq, samples: msg.samples });
      } else if (msg.type === "flush") {
        this.queue = [];
        this.readOffset = 0;
        this.reportSilence = true;
      }
    };
  }

  process(_inputs, outputs) {
    const hadAudio = this.queue.length > 0;
    const output = outputs[0][0];
    for (let i = 0; i < output.length; i++) {
      if (this.queue.length === 0) {
        output[i] = 0;
        continue;
      }
      const current = this.queue[0];
      output[i] = current.samples[this.readOffset++];
      if (this.readOffset >= current.samples.length) {
        this.queue.shift();
        this.readOffset = 0;
        // This chunk has now been fully written to the speaker output —
        // tell the main thread it's genuinely been heard, not just sent.
        this.port.postMessage({ type: "played", seq: current.seq });
      }
    }
    // Tell the main thread when playback genuinely runs dry, so it can tell
    // "assistant is audibly speaking" apart from "bridge is still speaking
    // server-side" — those two go out of sync whenever generation/transport
    // outruns real-time playback (the common case for short replies), which
    // otherwise leaves a tail of already-buffered audio the main thread
    // doesn't know is still playing.
    if (hadAudio && this.queue.length === 0) {
      this.port.postMessage({ type: "drained" });
    }
    // First quantum rendered after a flush, i.e. the moment output actually
    // went silent — the end point of the barge-in latency measurement
    // (see audio/latencyProbe.ts).
    if (this.reportSilence) {
      this.reportSilence = false;
      this.port.postMessage({ type: "silenced" });
    }
    return true;
  }
}

registerProcessor("playback-processor", PlaybackProcessor);
