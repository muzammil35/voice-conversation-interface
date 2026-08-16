import { useCallback, useRef, useState } from "react";
import { MicVAD } from "@ricky0123/vad-web";
// Vite's dev server refuses to serve .mjs/.js files placed under public/ via
// dynamic import() (only plain fetch()-style requests, like the .wasm binary
// and the AudioWorklet's addModule() below, are allowed from there) — so
// unlike the ONNX model and worklet bundle, these two load through Vite's
// own `?url` asset resolution instead of public/vad/, and get passed to
// onnxruntime-web explicitly (see ortConfig below) rather than relying on
// its default same-directory-as-the-wasm-binary lookup.
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import ortWasmMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import type { BridgeState } from "@voice-agent/core";
import { SAMPLE_RATE } from "./audio/constants";
import { playEarcon } from "./audio/earcons";
import { parseServerMessage } from "./ws/protocol";
import { applyTranscriptDelta, initialTranscriptState, type TranscriptLine } from "./transcript";

const WS_URL = import.meta.env.VITE_WS_URL || defaultWsUrl();

function defaultWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

// Client-side barge-in detection. Its only job is deciding *when to call
// interrupt()* — it doesn't need to transcribe anything, just tell speech
// apart from noise/silence/echo fast enough to feel responsive; the STT is
// what actually understands what was said.
//
// This used to be a hand-rolled RMS energy gate against a single threshold,
// calibrated against the room's ambient noise floor. That approach
// fundamentally traded off two failure modes against the same one number:
// raise it and normal conversational speech (especially through a laptop
// mic with noiseSuppression attenuating it) stopped registering; lower it
// and it also caught residual echo of the assistant's own TTS leaking back
// into the mic. A real speech classifier doesn't have that tradeoff — it
// can tell speech-shaped signal from noise at any volume — so this now
// runs Silero VAD (a small ONNX model, ~15ms/frame on CPU) client-side via
// onnxruntime-web/WASM, using the browser's existing mic stream and
// AudioContext (see MicVAD.new() below) rather than opening a second one.
// Assets live in public/vad/ — copied once from node_modules at integration
// time (see git history), matching how the existing mic/playback worklets
// are committed as static files rather than bundled.
//
// This does NOT solve the echo problem on its own: leaked TTS audio is
// *also* genuinely speech (the assistant's own voice), and a speech
// classifier can't tell "the user is talking" from "the room's speakers are
// audible in the mic" by content alone — that needs an actual reference-
// signal-aware double-talk detector, out of scope here. So the same
// defensive pattern as the old RMS version is kept in a new form: a
// stricter confidence bar applies only while assistant audio is actually
// playing (see VAD_PLAYBACK_STRICT_PROB below) rather than trusting Silero's
// own threshold blindly in the one window where its "is this speech"
// classification and "is this barge-in" question diverge.
// onSpeechRealStart only fires once this many *cumulative* speech-classified
// frames (32ms each) have been seen — a short "stop!"/"wait" barge-in
// attempt that doesn't accumulate enough of them before going quiet gets
// discarded as onVADMisfire instead, even though the model did detect real
// speech, just not enough of it fast enough. 200ms (6 frames) measured as
// needing 2-3 attempts in practice before it landed; 100ms (~3 frames) is
// the responsive end of what still meaningfully filters a single click/cough
// (see frame-processor.js's speechFrameCount logic — one bad frame can't
// satisfy this on its own).
const VAD_MIN_SPEECH_MS = 100;
// Required confidence while TTS audio is audibly playing, on top of Silero
// already having confirmed real sustained speech (onSpeechRealStart only
// fires after minSpeechMs — see above). 0.8 was too strict in practice: it
// silently rejected genuine "stop" barge-in attempts whose confirmed speech
// frames were confident enough to pass minSpeechMs but not quite 0.8 at the
// specific frame onSpeechRealStart fired on — indistinguishable in the old
// logs from a real misfire (see the log line at the rejection site now).
// 0.5 is a starting point, not a measured value — retune from what the
// `[barge-in] Real speech confirmed but rejected...` log reports in
// practice: raise it back up if the assistant's own voice starts
// self-triggering again, lower it further if real attempts still get
// rejected.
const VAD_PLAYBACK_STRICT_PROB = 0.5;

export interface VoiceSession {
  connected: boolean;
  state: BridgeState;
  transcript: TranscriptLine[];
  error: string | null;
  connect: () => Promise<void>;
  disconnect: () => void;
}

export function useVoiceSession(): VoiceSession {
  const [connected, setConnected] = useState(false);
  const [state, setState] = useState<BridgeState>("idle");
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [error, setError] = useState<string | null>(null);

  const ctxRef = useRef<AudioContext | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stateRef = useRef<BridgeState>("idle");
  const transcriptStateRef = useRef(initialTranscriptState());
  const interruptFiredRef = useRef(false);
  const isPlayingRef = useRef(false);
  const ignoreIncomingAudioRef = useRef(false);
  const micVadRef = useRef<MicVAD | null>(null);
  const lastSpeechProbRef = useRef(0);

  const disconnect = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
    // destroy() only tears down the VAD's own worklet node and releases the
    // ONNX model — it doesn't stop the shared mic stream or close the
    // shared AudioContext (see the pauseStream/audioContext options passed
    // into MicVAD.new() below), so this must run before those are torn down.
    void micVadRef.current?.destroy();
    micVadRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void ctxRef.current?.close();
    ctxRef.current = null;
    setConnected(false);
    setState("idle");
    stateRef.current = "idle";
    isPlayingRef.current = false;
    interruptFiredRef.current = false;
    ignoreIncomingAudioRef.current = false;
    lastSpeechProbRef.current = 0;
  }, []);

  const connect = useCallback(async () => {
    setError(null);
    transcriptStateRef.current = initialTranscriptState();
    setTranscript([]);

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    streamRef.current = stream;

    // Force the whole graph to run at the pipeline's fixed rate (see
    // audio/constants.ts). Without this, playback runs at the browser's
    // native device rate (commonly 48kHz) while the audio arriving from the
    // server is fixed at 16kHz PCM16 — the playback worklet writes it
    // straight through with no resampling, so it plays back ~3x too fast
    // (audible as a "chipmunk" pitch/speed-up). The mic capture worklet
    // already resamples dynamically to this rate regardless, so this only
    // changes playback's behavior, not mic capture's.
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    ctxRef.current = ctx;
    await ctx.audioWorklet.addModule("/worklets/mic-processor.js");
    await ctx.audioWorklet.addModule("/worklets/playback-processor.js");

    const ws = new WebSocket(WS_URL);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    const playbackNode = new AudioWorkletNode(ctx, "playback-processor", { outputChannelCount: [1] });
    playbackNode.connect(ctx.destination);
    playbackNode.port.onmessage = (event: MessageEvent<{ type: string }>) => {
      if (event.data.type === "drained") isPlayingRef.current = false;
    };

    const earconGain = ctx.createGain();
    earconGain.connect(ctx.destination);

    const micNode = new AudioWorkletNode(ctx, "mic-capture-processor", {
      processorOptions: { targetSampleRate: SAMPLE_RATE },
    });
    // Route through a muted gain to destination: keeps the worklet in the
    // active graph (so process() keeps firing) without an audible mic tap.
    const micSink = ctx.createGain();
    micSink.gain.value = 0;
    ctx.createMediaStreamSource(stream).connect(micNode).connect(micSink).connect(ctx.destination);

    function assistantIsActive(): boolean {
      return stateRef.current === "speaking" || stateRef.current === "thinking" || isPlayingRef.current;
    }

    const triggerBargeIn = () => {
      if (!assistantIsActive() || interruptFiredRef.current) return;
      // Silero already classifies this as confident, sustained speech (see
      // VAD_MIN_SPEECH_MS/onSpeechRealStart below), so this is only an
      // *extra* bar — see the file-level comment on VAD_PLAYBACK_STRICT_PROB
      // for why echo leakage during actual playback needs one at all. Logged
      // distinctly from onVADMisfire below: a rejection here means Silero
      // *did* confirm real, sustained speech (onSpeechRealStart only fires
      // after that), it just wasn't confident enough at this exact frame to
      // clear the extra playback-only bar — a silent no-op here was
      // indistinguishable from a genuine misfire and cost real barge-in
      // attempts (e.g. "stop") with no way to tell which one had happened.
      if (isPlayingRef.current && lastSpeechProbRef.current < VAD_PLAYBACK_STRICT_PROB) {
        console.log(
          `[barge-in] Real speech confirmed but rejected by playback-strict gate: ` +
            `prob=${lastSpeechProbRef.current.toFixed(2)} < ${VAD_PLAYBACK_STRICT_PROB}`,
        );
        return;
      }
      console.log(
        `[barge-in] VAD onset detected t=${performance.now().toFixed(1)}ms prob=${lastSpeechProbRef.current.toFixed(2)} ` +
          `bridgeState=${stateRef.current} isPlaying=${isPlayingRef.current}`,
      );
      interruptFiredRef.current = true;
      // Flush locally first: this is what actually delivers "no audio
      // tail" — it doesn't wait on a network round trip. The WS message
      // tells the bridge so it can stop generating and resolve the
      // pause/resume decision; that would be too slow to gate playback on.
      playbackNode.port.postMessage({ type: "flush" });
      isPlayingRef.current = false;
      // The server may have already sent (and this socket may still be
      // delivering) a few more audio chunks for the turn we just aborted
      // — they were in flight before the interrupt message reached it.
      // Drop those rather than let them resume playback right after the
      // flush. It's safe to stop dropping as soon as the next "state"
      // message arrives: the bridge only emits a state change after its
      // speaking loop has stopped calling onAudioChunk for the aborted
      // turn, and WS preserves per-connection message order, so no stale
      // audio chunk can arrive after that state message.
      ignoreIncomingAudioRef.current = true;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "interrupt" }));
    };

    micNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(event.data);
    };

    // Silero runs on its own MediaStreamAudioSourceNode tapping the same
    // shared `stream` and `ctx` (Web Audio allows multiple independent
    // source nodes off one MediaStream) — it does not touch the mic-capture
    // worklet's own audio path above, which stays solely responsible for
    // getting mic audio to the STT pipeline.
    MicVAD.new({
      model: "v5",
      audioContext: ctx,
      baseAssetPath: "/vad/",
      onnxWASMBasePath: "/vad/",
      minSpeechMs: VAD_MIN_SPEECH_MS,
      // Reuse the mic stream we already have and never actually release it
      // between pause/resume — this VAD instance's own lifecycle shouldn't
      // fight with the STT pipeline's need for a continuously-open stream.
      getStream: async () => stream,
      pauseStream: async () => {},
      resumeStream: async (s) => s,
      ortConfig: (ort) => {
        ort.env.logLevel = "error";
        // Avoids requiring cross-origin isolation beyond what's already set
        // up for the WASM binary itself (see vite.config.ts) — single
        // thread is plenty for a model this small.
        ort.env.wasm.numThreads = 1;
        // Overrides the onnxWASMBasePath default above (a plain "/vad/"
        // prefix onnxruntime-web can't use for the .mjs loader — see the
        // import comment at the top of this file) with explicit resolved
        // URLs for both files it actually needs.
        ort.env.wasm.wasmPaths = { wasm: ortWasmUrl, mjs: ortWasmMjsUrl };
      },
      onFrameProcessed: (probs) => {
        lastSpeechProbRef.current = probs.isSpeech;
      },
      // vad-web's own default onSpeechStart/onSpeechEnd callbacks log
      // unconditionally ("VAD | debug > Detected speech start/end", no way
      // to quiet them via config) for every segment — real or not, and
      // regardless of whether it's ever recognized as a genuine barge-in.
      // They're easy to misread as the actual trigger signal since they use
      // similar wording; overriding them as no-ops keeps the console to
      // only the lines that mean something here: `[barge-in] VAD onset
      // detected` (an interrupt actually fired) or `[barge-in] VAD misfire`
      // (detected, but too short to count — see VAD_MIN_SPEECH_MS above).
      onSpeechStart: () => {},
      onSpeechEnd: () => {},
      onSpeechRealStart: triggerBargeIn,
      onVADMisfire: () => console.log("[barge-in] VAD misfire (too short to count as real speech)"),
    })
      .then((vad) => {
        micVadRef.current = vad;
      })
      .catch((err) => {
        // Non-fatal: mic capture and STT keep working either way, this
        // only disables local barge-in detection for the session.
        console.error("[barge-in] Failed to initialize Silero VAD", err);
      });

    ws.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (typeof event.data === "string") {
        const msg = parseServerMessage(event.data);
        if (!msg) return;
        switch (msg.type) {
          case "state":
            stateRef.current = msg.state;
            ignoreIncomingAudioRef.current = false;
            if (msg.state !== "speaking" && msg.state !== "thinking" && !isPlayingRef.current) {
              interruptFiredRef.current = false;
            }
            setState(msg.state);
            break;
          case "transcript":
            transcriptStateRef.current = applyTranscriptDelta(transcriptStateRef.current, msg.delta);
            setTranscript(transcriptStateRef.current.lines);
            break;
          case "earcon":
            playEarcon(ctx, earconGain, msg.sound);
            break;
          case "error":
            setError(msg.message);
            break;
        }
      } else {
        if (ignoreIncomingAudioRef.current) return; // stale chunk from a turn we already aborted
        const int16 = new Int16Array(event.data);
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 0x8000;
        isPlayingRef.current = true;
        playbackNode.port.postMessage({ type: "push", samples: float32 }, [float32.buffer]);
      }
    };

    ws.onclose = () => disconnect();
    ws.onerror = () => setError("Connection to server failed.");

    setConnected(true);
  }, [disconnect]);

  return { connected, state, transcript, error, connect, disconnect };
}
