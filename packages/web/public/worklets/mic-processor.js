// AudioWorkletProcessor runs on the audio rendering thread, so it's a
// standalone script (no bundler, no imports) loaded via addModule().
//
// Captures mono mic input at the browser's native sample rate, downsamples
// it to the pipeline's fixed 16kHz via linear interpolation, converts to
// PCM16, and posts each ~20ms chunk to the main thread as a transferable
// ArrayBuffer ready to send straight over the WebSocket.

function downsampleToPcm16(input, nativeRate, targetRate) {
  const ratio = nativeRate / targetRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIndex = i * ratio;
    const i0 = Math.floor(srcIndex);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = srcIndex - i0;
    const sample = input[i0] * (1 - frac) + input[i1] * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

class MicCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options.processorOptions || {};
    this.targetRate = opts.targetSampleRate || 16000;
    this.chunkNativeSamples = Math.round(sampleRate * 0.02); // ~20ms
    this.pending = [];
    this.pendingLength = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;

    this.pending.push(channel.slice());
    this.pendingLength += channel.length;

    if (this.pendingLength >= this.chunkNativeSamples) {
      const merged = new Float32Array(this.pendingLength);
      let offset = 0;
      for (const c of this.pending) {
        merged.set(c, offset);
        offset += c.length;
      }
      this.pending = [];
      this.pendingLength = 0;

      const pcm16 = downsampleToPcm16(merged, sampleRate, this.targetRate);
      this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
    }
    return true;
  }
}

registerProcessor("mic-capture-processor", MicCaptureProcessor);
