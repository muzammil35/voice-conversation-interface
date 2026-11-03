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
import type { BridgeState, TranscriptDelta } from "@voice-agent/core";
import { SAMPLE_RATE } from "./audio/constants";
import { BargeInLatencyProbe } from "./audio/latencyProbe";
import { playEarcon } from "./audio/earcons";
import { parseServerMessage } from "./ws/protocol";
import { applyTranscriptDelta, initialTranscriptState, type TranscriptLine } from "./transcript";

const WS_URL = import.meta.env.VITE_WS_URL || defaultWsUrl();

function defaultWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  // GitHub Codespaces forwards each port to a different hostname, with the
  // port number baked in as a "-<port>" segment right before the domain
  // (e.g. <name>-5173.app.github.dev) — same-origin derivation below would
  // otherwise point the WS connection at the web server's own forwarded
  // host instead of the actual WS server on 8080. Detected and rewritten
  // here from window.location.host itself, at runtime, in the browser —
  // NOT via devcontainer.json env-var substitution (tried that first;
  // ${containerEnv:CODESPACE_NAME} doesn't actually resolve, confirmed live
  // — Codespaces injects that var later via shell profile scripts when a
  // terminal starts, not as container-level env visible at the point
  // devcontainer.json's remoteEnv gets evaluated). The regex doesn't
  // hardcode "app.github.dev" specifically so a forwarding-domain change
  // doesn't silently break this; "-5173" only ever appears here as
  // Codespaces' own port-forwarding hostname convention — plain "5173" in
  // "localhost:5173" has no leading "-", so this can't misfire there.
  const codespacesMatch = window.location.host.match(/^(.+)-5173(\..+)$/);
  if (codespacesMatch) {
    return `wss://${codespacesMatch[1]}-8080${codespacesMatch[2]}/ws`;
  }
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
// Assets live in public/vad/ as plain static files, matching how the
// existing mic/playback worklets are served — but unlike those, these two
// aren't committed: they're byte-identical to files already shipped inside
// the @ricky0123/vad-web dependency, so scripts/copy-vad-assets.js (the
// root package.json's postinstall) copies them out of node_modules on every
// install instead. See README's Codespaces section for why.
//
// This does NOT solve the echo problem on its own: leaked TTS audio is
// *also* genuinely speech (the assistant's own voice), and a speech
// classifier can't tell "the user is talking" from "the room's speakers are
// audible in the mic" by content alone — that needs an actual reference-
// signal-aware double-talk detector, out of scope here.
//
// An earlier version of this file added an extra confidence bar
// specifically while assistant audio was playing, on the theory that echo
// leakage would read as lower-confidence than a live, close-mic'd voice.
// Live testing didn't bear that out: three rounds of live testing each
// found genuine, Silero-confirmed "stop" attempts (real enough to satisfy
// onSpeechRealStart's own minSpeechMs bar) landing at confidences as low as
// 0.40 — well below even a loosened 0.5 gate — while zero self-triggering
// incidents were observed on the assistant's own voice under Silero (unlike
// under the old RMS gate, which this replaced specifically because of that
// problem). Given no measured evidence the extra gate was still catching
// real echo, and clear evidence it was rejecting real barge-in, it's
// removed rather than re-tuned again blind — this is a known, accepted gap
// (self-echo could in principle still self-trigger; it just hasn't been
// observed to), not a solved problem. Revisit if self-triggering actually
// resurfaces, ideally with a real reference-signal-aware fix rather than
// another guessed threshold.
//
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

export interface VoiceSession {
  connected: boolean;
  state: BridgeState;
  transcript: TranscriptLine[];
  error: string | null;
  connect: () => Promise<void>;
  disconnect: () => void;
}

// connect() had no error handling at all until this was added: a rejected
// getUserMedia() (denied permission, no mic device, insecure context, an
// OS-level grab failure) or a failed addModule() propagated straight out of
// the hook with no setError call anywhere on that path. App.tsx's caller
// only console.error'd it — the error banner never rendered anything, so a
// real permission denial on mobile was indistinguishable from the button
// silently doing nothing. DOMException.name is the only reliable signal
// getUserMedia gives for *why* it failed (the message string isn't
// standardized across browsers), so switch on that rather than trying to
// pattern-match err.message.
// Coarse UA sniff, deliberately not trying to distinguish iOS vs. Android or
// identify the specific browser: this only ever gates one extra advisory
// sentence in an error message, never actual behavior, so a false
// positive/negative here just means a slightly-off tip, not a broken
// feature — not worth a more precise (and more fragile) detection method.
function isMobileDevice(): boolean {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

function describeConnectError(err: unknown): string {
  // Checked first, ahead of the DOMException branch below: on an insecure
  // origin (plain http://, not localhost) browsers don't expose
  // navigator.mediaDevices at all, so `navigator.mediaDevices.getUserMedia`
  // throws a plain TypeError ("Cannot read properties of undefined") before
  // a permission prompt ever has a chance to appear — a completely different
  // failure than the user denying the mic, but easy to mistake for one from
  // the outside ("mic doesn't work") since both end up erroring out of the
  // same call. Caught explicitly here so that case gets a message that
  // actually points at the real cause instead of falling through to the
  // generic fallback below.
  if (!window.isSecureContext) {
    return "Microphone needs HTTPS.";
  }
  if (err instanceof DOMException) {
    switch (err.name) {
      case "NotAllowedError":
        // Kept to one short sentence per platform, not a full instructions
        // dump — this is a status banner, not a help page. The mobile
        // variant exists because live testing on iOS Chrome found the
        // in-browser site setting alone doesn't fix it there; mic access is
        // also gated at the OS level, per-app. Reload after changing either
        // setting — most mobile browsers cache the denial for the current
        // page load.
        return isMobileDevice()
          ? "Mic access denied. Check this app's mic permission in your phone's Settings, then reload."
          : "Mic access denied. Allow it in site settings, then reload.";
      case "NotFoundError":
        return "No microphone found.";
      case "NotReadableError":
        return "Microphone is in use by another app.";
      case "SecurityError":
        return "Microphone needs HTTPS.";
      default:
        return `Couldn't access the microphone (${err.name}).`;
    }
  }
  if (!navigator.mediaDevices) {
    return "This browser doesn't support microphone access.";
  }
  return "Couldn't start the session. Try again.";
}

export function useVoiceSession(): VoiceSession {
  const [connected, setConnected] = useState(false);
  const [state, setState] = useState<BridgeState>("idle");
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [error, setError] = useState<string | null>(null);

  const ctxRef = useRef<AudioContext | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Detached <audio> element the assistant's TTS is actually routed through
  // (see the MediaStreamAudioDestinationNode wiring below) rather than
  // straight to ctx.destination — an attempt at the echo-cancellation gap
  // documented above VAD_MIN_SPEECH_MS: raw AudioWorkletNode output isn't
  // guaranteed to register as an echo reference for the mic's
  // echoCancellation constraint on every browser, since browsers' built-in
  // AEC is commonly implemented around recognized playback elements
  // (<audio>/<video>/RTCPeerConnection), not arbitrary Web Audio API
  // destinations. Routing through a real element gives the browser's AEC an
  // actual chance to cancel it. Not proven to fix the self-triggering gap —
  // needs live testing to confirm; if it doesn't help, the gap is still the
  // known, accepted one documented above (headphones is the reliable
  // mitigation either way).
  const playbackAudioElRef = useRef<HTMLAudioElement | null>(null);
  const stateRef = useRef<BridgeState>("idle");
  const transcriptStateRef = useRef(initialTranscriptState());
  const interruptFiredRef = useRef(false);
  const isPlayingRef = useRef(false);
  const ignoreIncomingAudioRef = useRef(false);
  const micVadRef = useRef<MicVAD | null>(null);
  const lastSpeechProbRef = useRef(0);
  // Audio chunks are tagged with a monotonic seq as they're pushed to the
  // playback worklet; the worklet acks each one (via "played", see
  // playback-processor.js) only once it's actually been rendered to the
  // speaker. audioSeqRef is "how much audio has been sent to the worklet so
  // far"; playedSeqRef is "how much of that has actually been heard" — the
  // gap between them is exactly the not-yet-audible tail that caused the
  // transcript/audio desync (see pendingFinalsRef below).
  const audioSeqRef = useRef(0);
  const playedSeqRef = useRef(0);
  // "final" assistant transcript deltas (see Bridge.speakSentence) arrive as
  // soon as the *server* has sent all of a sentence's audio, which is well
  // before the client has finished *playing* it — generation/transport
  // routinely outrun real-time playback (see assistantIsActive()'s doc
  // comment). Applying a final delta immediately would show a sentence as
  // "said" before it's audible, so instead it's held here — stamped with the
  // audioSeqRef boundary its audio ends at — until playedSeqRef confirms
  // that much has genuinely played. A barge-in flush discards whatever's
  // still pending here rather than applying it, since that audio was cut off
  // and never confirmed heard in full.
  const pendingFinalsRef = useRef<{ delta: TranscriptDelta; boundarySeq: number }[]>([]);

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
    if (playbackAudioElRef.current) {
      playbackAudioElRef.current.pause();
      playbackAudioElRef.current.srcObject = null;
      playbackAudioElRef.current = null;
    }
    void ctxRef.current?.close();
    ctxRef.current = null;
    setConnected(false);
    setState("idle");
    stateRef.current = "idle";
    isPlayingRef.current = false;
    interruptFiredRef.current = false;
    ignoreIncomingAudioRef.current = false;
    lastSpeechProbRef.current = 0;
    audioSeqRef.current = 0;
    playedSeqRef.current = 0;
    pendingFinalsRef.current = [];
  }, []);

  const connect = useCallback(async () => {
    setError(null);
    transcriptStateRef.current = initialTranscriptState();
    setTranscript([]);

    try {
      await connectInner();
    } catch (err) {
      console.error(err);
      setError(describeConnectError(err));
      // Undo whatever partially succeeded before the failure (e.g. the mic
      // stream was granted but addModule() then threw) so a retry doesn't
      // reuse closed/half-open resources.
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      void ctxRef.current?.close();
      ctxRef.current = null;
      wsRef.current?.close();
      wsRef.current = null;
      setConnected(false);
    }
  }, []);

  async function connectInner() {
    const stream = await navigator.mediaDevices.getUserMedia({
      // noiseSuppression off: it was attenuating quieter speech before
      // Silero ever saw it, working against the lowered
      // positiveSpeechThreshold set below in MicVAD.new(). Trade-off: more
      // raw noise/echo reaches the VAD unfiltered too.
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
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
    // Routed through a real <audio> element rather than straight to
    // ctx.destination — see playbackAudioElRef's doc comment above for why.
    const playbackDest = ctx.createMediaStreamDestination();
    playbackNode.connect(playbackDest);
    const playbackAudioEl = new Audio();
    playbackAudioEl.srcObject = playbackDest.stream;
    playbackAudioElRef.current = playbackAudioEl;
    void playbackAudioEl.play();
    const latencyProbe = new BargeInLatencyProbe(ctx);
    playbackNode.port.onmessage = (event: MessageEvent<{ type: string; seq?: number }>) => {
      if (event.data.type === "silenced") {
        latencyProbe.markSilenced();
        return;
      }
      if (event.data.type === "played" && typeof event.data.seq === "number") {
        playedSeqRef.current = event.data.seq;
        drainPendingFinals();
        // Tells the bridge this chunk was genuinely heard, not just sent —
        // see Bridge.paceForPlayback/WsBridgeOutput.waitForPlayback. This
        // seq is a purely local count of binary frames received (see
        // audioSeqRef above); it lines up with the server's own send-order
        // seq by construction, since WS preserves per-connection message
        // order and every send has exactly one corresponding receive here.
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "played", seq: event.data.seq }));
        }
        return;
      }
      if (event.data.type === "drained") {
        isPlayingRef.current = false;
        // Playback just genuinely stopped. If the bridge already raced ahead
        // to "listening"/"thinking"/"speaking"-for-the-next-turn while this
        // tail was still draining (see assistantIsActive()'s doc comment),
        // no further "state" message may ever arrive with the right shape to
        // clear interruptFiredRef via the ws.onmessage handler below — that
        // handler only clears it on states other than thinking/speaking, but
        // the very next turn starts with exactly those states. Clearing it
        // here too, keyed off the same assistantIsActive() check, is what
        // actually unsticks it in that case.
        if (!assistantIsActive()) interruptFiredRef.current = false;
        // Same gap, UI side: the displayed state was pinned to "speaking" by
        // derivedDisplayState() while this tail was playing, and nothing else
        // is guaranteed to re-render once it stops — snap the display to
        // whatever the bridge already told us (stateRef.current) now.
        setState(derivedDisplayState());
      }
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

    // Applies any pending "final" assistant transcript deltas whose audio
    // has now been confirmed played (see pendingFinalsRef's doc comment).
    // Called whenever playedSeqRef advances or a new final delta arrives —
    // either can be the one that makes a pending entry newly eligible.
    function drainPendingFinals() {
      while (pendingFinalsRef.current.length > 0 && pendingFinalsRef.current[0].boundarySeq <= playedSeqRef.current) {
        const { delta } = pendingFinalsRef.current.shift()!;
        transcriptStateRef.current = applyTranscriptDelta(transcriptStateRef.current, delta);
      }
      setTranscript(transcriptStateRef.current.lines);
    }

    // stateRef is the single source of truth for "what did the bridge last
    // say" — this derives what to actually render from it. The two can
    // diverge because the bridge routinely reports "listening" (or the next
    // turn's "thinking"/"speaking") before the client finishes draining
    // already-buffered audio (see assistantIsActive() above and the
    // interruptFiredRef bug this same gap caused). While that tail is still
    // audibly playing, showing "speaking" is what's actually true from the
    // user's perspective; once isPlayingRef goes false, the display catches
    // up to whatever the bridge already told us.
    function derivedDisplayState(): BridgeState {
      if (isPlayingRef.current && stateRef.current !== "speaking") return "speaking";
      return stateRef.current;
    }

    const triggerBargeIn = () => {
      if (!assistantIsActive() || interruptFiredRef.current) return;
      // Trusting Silero's own onSpeechRealStart directly here — see the
      // file-level comment above VAD_MIN_SPEECH_MS for why the extra
      // playback-only confidence gate this used to have was removed.
      console.log(
        `[barge-in] VAD onset detected t=${performance.now().toFixed(1)}ms prob=${lastSpeechProbRef.current.toFixed(2)} ` +
          `bridgeState=${stateRef.current} isPlaying=${isPlayingRef.current}`,
      );
      interruptFiredRef.current = true;
      latencyProbe.markOnset();
      // Flush locally first: this is what actually delivers "no audio
      // tail" — it doesn't wait on a network round trip. The WS message
      // tells the bridge so it can stop generating and resolve the
      // pause/resume decision; that would be too slow to gate playback on.
      playbackNode.port.postMessage({ type: "flush" });
      isPlayingRef.current = false;
      // Snap the displayed state now, the same way the "drained" handler
      // does — and it's load-bearing here, not just a nicety: "drained"
      // itself never fires after a flush (queue is cleared synchronously,
      // before the next process() callback would notice it ran dry), and
      // the server may never send a follow-up "state" message either — if
      // generation/transport already outran playback and the bridge had
      // already finished this turn server-side by the time this interrupt()
      // arrives, it's a documented no-op (interruptedWithNothingToResume)
      // that returns without emitting one. Without this call, derivedDisplayState()
      // would never be re-evaluated, and the UI stays pinned on "speaking"
      // indefinitely even though playback has genuinely stopped.
      setState(derivedDisplayState());
      // Whatever's still pending here was cut off before its audio was
      // confirmed fully played — discard rather than show text the user
      // never actually heard in full. (The live LLM-text preview that used
      // to need the same treatment here no longer exists — see the
      // "transcript" case's assistant-non-final branch below.)
      pendingFinalsRef.current = [];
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

    /* 
    mic-capture path that sends PCM16 audio chunk to server as a raw binary WS frame.
    Keeps running regardless of barge-in state, feeds Deepgram STT
    */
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
      // Library default is 0.3 (frame-processor.js). Lowered so a frame
      // needs less confidence to count as speech at all, biasing toward
      // catching barge-in attempts sooner/quieter — paired with
      // noiseSuppression: false above, which means more raw signal
      // (including echo/ambient noise) reaches this threshold unfiltered.
      // If self-triggering on the assistant's own TTS leaking into the mic
      // shows up in live testing, this is the first knob to revert.
      positiveSpeechThreshold: 0.3,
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
      // Still overridden rather than left default, but now also the start
      // point of the barge-in latency measurement (audio/latencyProbe.ts).
      onSpeechStart: () => latencyProbe.markSpeechStart(),
      // interruptFiredRef dedupes repeat interrupt() sends within one
      // continuous utterance — its natural lifecycle is the user's own
      // speech segment, not the assistant's state. Resetting it here (segment
      // genuinely ended) instead of only via assistant-state transitions
      // (see the "state" handler and playbackNode's "drained" handler below)
      // fixes a real stuck-flag bug found via live testing: when a barge-in
      // lands right as the bridge has already raced ahead to "listening"
      // (see assistantIsActive()'s doc comment), the server's interrupt()
      // no-ops without ever emitting a "state" message, and the local flush
      // this fires already empties the playback queue before "drained" can
      // ever fire for it either — so neither existing reset path is
      // guaranteed to run, and the flag could stay stuck true across many
      // subsequent turns, silently swallowing every barge-in attempt after
      // the first. The fix doesn't need to know anything about the
      // assistant's state at all: once this utterance is over, the next one
      // deserves a clean attempt.
      onSpeechEnd: () => {
        interruptFiredRef.current = false;
      },
      onSpeechRealStart: triggerBargeIn,
      onVADMisfire: () => {
        console.log("[barge-in] VAD misfire (too short to count as real speech)");
        interruptFiredRef.current = false;
      },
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
            if (!assistantIsActive()) interruptFiredRef.current = false;
            setState(derivedDisplayState());
            break;
          case "transcript":
            if (msg.delta.speaker === "assistant" && msg.delta.final) {
              // ignoreIncomingAudioRef means this turn's trailing audio
              // chunks are already being silently dropped (see triggerBargeIn
              // and the binary branch below) because they're in-flight
              // leftovers from a turn we already aborted locally. A "final"
              // for that same stale turn is subject to the identical race —
              // and worse than just showing stale text, queuing it would
              // stamp it with whatever audioSeqRef happens to be *now* (its
              // own chunks were just dropped, so that number means nothing
              // for it), which a later unrelated turn's playback could
              // satisfy and wrongly resurrect this text. Drop it outright,
              // same as the audio it belongs to.
              if (ignoreIncomingAudioRef.current) break;
              // Hold until playback confirms this sentence's audio has
              // actually been heard — see pendingFinalsRef's doc comment.
              pendingFinalsRef.current.push({ delta: msg.delta, boundarySeq: audioSeqRef.current });
              drainPendingFinals();
            } else if (msg.delta.speaker === "assistant") {
              // Streaming (`final: false`) assistant deltas are raw LLM
              // text, emitted the instant the dialog generates it — well
              // before TTS/playback even starts on it (see pullDialog).
              // Showing that as a live "typing" preview is what caused the
              // original bug this pending-finals gating fixed: the whole
              // reply would render immediately, then get overwritten
              // sentence-by-sentence as playback caught up, looking like
              // "shows everything, then erases and re-reveals it." There's
              // no way to show a preview here without leaking unconfirmed
              // text, so it's dropped outright — `StateIndicator` already
              // covers "assistant is thinking/speaking" while a sentence's
              // audio is in flight but not yet confirmed played.
            } else {
              transcriptStateRef.current = applyTranscriptDelta(transcriptStateRef.current, msg.delta);
              setTranscript(transcriptStateRef.current.lines);
            }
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
        const seq = ++audioSeqRef.current;
        playbackNode.port.postMessage({ type: "push", seq, samples: float32 }, [float32.buffer]);
      }
    };

    ws.onclose = () => disconnect();
    ws.onerror = () => setError("Connection to server failed.");

    setConnected(true);
  }

  return { connected, state, transcript, error, connect, disconnect };
}
