import { useCallback, useRef, useState } from "react";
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

// Client-side VAD tuning. This is a coarse energy gate whose only job is to
// decide *when to call interrupt()* — it doesn't need to be a good VAD,
// just a fast and cheap one; the STT is what actually understands speech.
// A short sustained-energy window (rather than a single loud chunk) avoids
// a cough or a click firing a false barge-in. See README for measured
// latency from speech onset to audio silence.
//
// A single hardcoded RMS threshold doesn't work across rooms/mics: set high
// enough to ignore a noisy room, it also misses normal conversational
// speech on a quiet one; set low enough to catch quiet speech, it also
// catches residual echo of the assistant's own TTS leaking back into the
// mic (getUserMedia's echoCancellation helps but isn't perfect, especially
// on laptop speakers sitting right next to the mic). So the threshold is
// calibrated against this session's actual ambient noise floor instead of
// a magic number, and a further margin is applied only while audio is
// actually playing out loud (the only window where echo leakage is
// possible at all) — see VAD_PLAYBACK_ECHO_MARGIN below.
const VAD_RMS_FLOOR = 280; // absolute minimum threshold even in a dead-silent room
const VAD_THRESHOLD_MULTIPLIER = 2.0; // how far above the measured noise floor counts as speech
const VAD_PLAYBACK_ECHO_MARGIN = 2.5; // extra multiplier while TTS audio is audibly playing — kept
// high (net ~5x noise floor during playback, vs. only ~2x otherwise) so lowering the base
// multiplier for quieter-speech sensitivity doesn't reopen the echo-triggered false positives
// this margin was originally added to prevent — see the comment above.
const VAD_CALIBRATION_MS = 400; // sampled once, right after connect, before the assistant ever speaks
const CHUNK_MS = 20; // matches the mic worklet's post interval
const VAD_CALIBRATION_CHUNKS = Math.ceil(VAD_CALIBRATION_MS / CHUNK_MS);
const VAD_ONSET_MS = 150;
const VAD_ONSET_CHUNKS = Math.ceil(VAD_ONSET_MS / CHUNK_MS);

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
  const speechChunkCountRef = useRef(0);
  const interruptFiredRef = useRef(false);
  const isPlayingRef = useRef(false);
  const ignoreIncomingAudioRef = useRef(false);
  const vadThresholdRef = useRef(VAD_RMS_FLOOR);
  const calibrationSumRef = useRef(0);
  const calibrationCountRef = useRef(0);
  const calibratedRef = useRef(false);

  const disconnect = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void ctxRef.current?.close();
    ctxRef.current = null;
    setConnected(false);
    setState("idle");
    stateRef.current = "idle";
    isPlayingRef.current = false;
    interruptFiredRef.current = false;
    speechChunkCountRef.current = 0;
    ignoreIncomingAudioRef.current = false;
    vadThresholdRef.current = VAD_RMS_FLOOR;
    calibrationSumRef.current = 0;
    calibrationCountRef.current = 0;
    calibratedRef.current = false;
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

    const runVad = (buffer: ArrayBuffer) => {
      const samples = new Int16Array(buffer);
      let sumSquares = 0;
      for (let i = 0; i < samples.length; i++) sumSquares += samples[i] * samples[i];
      const rms = Math.sqrt(sumSquares / samples.length);

      // Calibrate against this session's actual ambient noise floor during
      // the initial "listening" window, before the assistant has ever
      // spoken — there's no echo risk yet, so whatever energy shows up here
      // is genuinely room/mic noise, not TTS leakage. If a reply starts
      // before calibration finishes (fast first turn), the floor constant
      // is used as a fallback; that's an acceptable PoC edge case.
      if (!calibratedRef.current) {
        if (stateRef.current === "listening" && !assistantIsActive()) {
          calibrationSumRef.current += rms;
          calibrationCountRef.current += 1;
          if (calibrationCountRef.current >= VAD_CALIBRATION_CHUNKS) {
            const noiseFloor = calibrationSumRef.current / calibrationCountRef.current;
            vadThresholdRef.current = Math.max(VAD_RMS_FLOOR, noiseFloor * VAD_THRESHOLD_MULTIPLIER);
            calibratedRef.current = true;
            console.log(`[barge-in] VAD calibrated: noiseFloor=${noiseFloor.toFixed(0)} threshold=${vadThresholdRef.current.toFixed(0)}`);
          }
        } else if (assistantIsActive()) {
          // Reply started before calibration finished — stop waiting and
          // fall back to the floor rather than calibrating against
          // TTS-active audio, which would poison the noise floor.
          calibratedRef.current = true;
        }
      }

      // Extra margin only while audio is actually playing out loud: that's
      // the one window where mic pickup of the assistant's own voice
      // (imperfect echo cancellation) is possible at all. Before playback
      // starts (e.g. "thinking") there's nothing to leak, so the base
      // calibrated threshold stays sensitive to genuine early barge-in.
      const threshold = isPlayingRef.current
        ? vadThresholdRef.current * VAD_PLAYBACK_ECHO_MARGIN
        : vadThresholdRef.current;

      // A leaky counter, not a hard reset-on-any-dip: real speech has brief
      // energy dips between syllables, and requiring every single 20ms
      // chunk in the window to be loud made genuine barge-in attempts miss
      // the threshold whenever one chunk dipped quiet. This still requires
      // *net* sustained voice activity (a single loud blip decays back out
      // over a few quiet chunks) without being fragile to normal speech
      // texture.
      const delta = rms > threshold ? 1 : -1;
      speechChunkCountRef.current = Math.min(
        VAD_ONSET_CHUNKS,
        Math.max(0, speechChunkCountRef.current + delta),
      );

      // Generation/transport is usually much faster than real-time audio
      // playback, so the bridge frequently finishes a whole reply and goes
      // back to "listening" server-side while the client is still audibly
      // playing several seconds of already-buffered audio. Gating solely on
      // server state left that tail un-interruptible: talking over it did
      // nothing, and the trailing audio kept playing while the new turn's
      // reply started on top of it. `isPlayingRef` tracks the client's own
      // playback queue (see the worklet's "drained" message) so this covers
      // that tail too, not just the server-recognized speaking/thinking window.
      if (assistantIsActive() && !interruptFiredRef.current && speechChunkCountRef.current >= VAD_ONSET_CHUNKS) {
        console.log(
          `[barge-in] VAD onset detected t=${performance.now().toFixed(1)}ms rms=${rms.toFixed(0)} ` +
            `bridgeState=${stateRef.current} isPlaying=${isPlayingRef.current}`,
        );
        interruptFiredRef.current = true;
        // Reset rather than leave this capped at the threshold: the leaky
        // counter otherwise stays saturated for as long as you keep
        // talking, so if the very next turn starts "thinking" while you're
        // still mid-sentence (you just spoke to trigger it), the stale
        // count would immediately clear VAD_ONSET_CHUNKS again on the next
        // chunk and self-interrupt that brand new turn before it ever
        // speaks. Resetting means the next barge-in needs its own fresh
        // sustained window, same as the first one did.
        speechChunkCountRef.current = 0;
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
      }
    };

    function assistantIsActive(): boolean {
      return stateRef.current === "speaking" || stateRef.current === "thinking" || isPlayingRef.current;
    }

    micNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      runVad(event.data);
      if (ws.readyState === WebSocket.OPEN) ws.send(event.data);
    };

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
