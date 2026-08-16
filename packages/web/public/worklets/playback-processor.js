// Streaming playback with a sample-accurate hard stop: the main thread
// pushes Float32 chunks (already decoded from incoming PCM16) as they
// arrive over the WebSocket, and process() drains them into the output
// one sample at a time. "flush" clears the queue synchronously, so the
// very next render quantum — worst case ~2.7ms at 48kHz — goes silent.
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
        this.queue.push(msg.samples);
      } else if (msg.type === "flush") {
        this.queue = [];
        this.readOffset = 0;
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
      output[i] = current[this.readOffset++];
      if (this.readOffset >= current.length) {
        this.queue.shift();
        this.readOffset = 0;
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
    return true;
  }
}

registerProcessor("playback-processor", PlaybackProcessor);
