import type { STT } from "../interfaces/stt";
import type { TTS } from "../interfaces/tts";
import type { Dialog } from "../dialog/dialog";
import type { ToBridge } from "../dialog/protocol";
import type { AudioStream } from "../types";
import type { BridgeOutput, BridgeState } from "./output";
import { Turn } from "./turn";
import { extractSentences } from "./sentences";

export interface BridgeOptions {
  /** Silence gap (ms) after which a `pause_detected` is sent to dialog. */
  pauseThresholdMs?: number;
  /** Phrases in the utterance right after a pause that mean "keep going". */
  resumePhrases?: string[];
  /** Phrases in the utterance right after a pause that mean "abandon it". */
  cancelPhrases?: string[];
}

const DEFAULT_OPTIONS: Required<BridgeOptions> = {
  pauseThresholdMs: 400,
  resumePhrases: ["keep going", "continue", "go on", "go ahead"],
  cancelPhrases: ["cancel", "never mind", "nevermind", "stop", "forget it"],
};

export interface BridgeDeps {
  stt: STT;
  tts: TTS;
  dialog: Dialog;
  output: BridgeOutput;
  options?: BridgeOptions;
}

interface PendingResume {
  sentences: string[];
}

/**
 * The reusable core: orchestrates STT -> dialog -> TTS, owns the
 * listening/thinking/speaking/paused state machine, and implements
 * barge-in (interrupt()), resume, cancel, and endpointing. Every
 * dependency is an interface, so swapping a provider or the dialog never
 * touches this file.
 */
export class Bridge {
  private readonly stt: STT;
  private readonly tts: TTS;
  private readonly dialog: Dialog;
  private readonly output: BridgeOutput;
  private readonly options: Required<BridgeOptions>;

  private state: BridgeState = "idle";
  private currentTurn: Turn | null = null;
  private pendingResume: PendingResume | null = null;
  private pauseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: BridgeDeps) {
    this.stt = deps.stt;
    this.tts = deps.tts;
    this.dialog = deps.dialog;
    this.output = deps.output;
    this.options = { ...DEFAULT_OPTIONS, ...deps.options };
  }

  getState(): BridgeState {
    return this.state;
  }

  /** Runs for the lifetime of the session; resolves when the audio stream ends. */
  async start(audio: AudioStream): Promise<void> {
    this.setState("listening");
    this.output.onEarcon("listening");
    await this.runSttLoop(audio);
  }

  /** Called by VAD (or, in tests, directly) the instant the user starts talking. */
  interrupt(): void {
    if (this.state !== "speaking" && this.state !== "thinking") return;
    const turn = this.currentTurn;
    if (!turn) return;

    turn.aborted = true;
    this.currentTurn = null;
    this.clearPauseTimer();
    void this.resolveInterrupt(turn);
  }

  // ---- STT loop -----------------------------------------------------

  private async runSttLoop(audio: AudioStream): Promise<void> {
    try {
      for await (const event of this.stt.transcribeStream(audio)) {
        this.clearPauseTimer();
        this.output.onTranscriptDelta({ speaker: "user", text: event.text, final: event.final });

        if (event.final) {
          this.handleUserUtterance(event.text);
        } else {
          this.armPauseTimer();
        }
      }
    } catch (err) {
      this.handleError(err);
    }
  }

  private armPauseTimer(): void {
    this.clearPauseTimer();
    this.pauseTimer = setTimeout(() => this.firePauseDetected(), this.options.pauseThresholdMs);
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = undefined;
    }
  }

  private firePauseDetected(): void {
    void (async () => {
      try {
        for await (const out of this.dialog.handle({ type: "pause_detected", t: Date.now() })) {
          if (out.type === "earcon") this.output.onEarcon(out.sound);
        }
      } catch {
        // pause_detected is informational only; a dialog error here must not kill the session.
      }
    })();
  }

  // ---- Turn dispatch --------------------------------------------------

  private handleUserUtterance(text: string): void {
    if (this.state === "listening") {
      void this.processNewTurn(text);
    } else if (this.state === "paused") {
      this.resolvePause(text);
    }
    // thinking/speaking: real barge-in comes through interrupt() (VAD), not
    // through STT finals arriving mid-reply, so we've already recorded the
    // transcript above and there's nothing further to do here.
  }

  private async processNewTurn(text: string): Promise<void> {
    this.setState("thinking");
    const turn = new Turn();
    this.currentTurn = turn;
    try {
      const stream = this.dialog.handle({ type: "utterance", text, t: Date.now() });
      await Promise.all([this.pullDialog(stream, turn), this.consumeQueue(turn)]);
      if (this.currentTurn === turn) {
        this.currentTurn = null;
        if (!turn.aborted) this.setState("listening");
      }
    } catch (err) {
      if (this.currentTurn === turn) this.currentTurn = null;
      turn.aborted = true;
      this.handleError(err);
    }
  }

  private resolvePause(text: string): void {
    const normalized = text.trim().toLowerCase();
    const pending = this.pendingResume;
    this.pendingResume = null;

    if (pending && this.matches(normalized, this.options.resumePhrases)) {
      void this.resumeTurn(pending.sentences);
    } else if (this.matches(normalized, this.options.cancelPhrases)) {
      this.setState("listening");
    } else {
      void this.processNewTurn(text);
    }
  }

  private async resumeTurn(sentences: string[]): Promise<void> {
    const turn = new Turn();
    this.currentTurn = turn;
    for (const s of sentences) turn.queue.push(s);
    turn.queue.close();
    try {
      await this.consumeQueue(turn);
      if (this.currentTurn === turn) {
        this.currentTurn = null;
        if (!turn.aborted) this.setState("listening");
      }
    } catch (err) {
      if (this.currentTurn === turn) this.currentTurn = null;
      turn.aborted = true;
      this.handleError(err);
    }
  }

  private matches(text: string, phrases: string[]): boolean {
    return phrases.some((p) => text.includes(p));
  }

  // ---- Dialog -> sentence queue -> TTS pipeline -----------------------

  private async pullDialog(stream: AsyncIterable<ToBridge>, turn: Turn): Promise<void> {
    let buffer = "";
    try {
      for await (const msg of stream) {
        if (turn.aborted) break;
        if (msg.type === "earcon") {
          this.output.onEarcon(msg.sound);
        } else if (msg.type === "say") {
          buffer += msg.text;
          this.output.onTranscriptDelta({ speaker: "assistant", text: msg.text, final: false });
          const { sentences, remainder } = extractSentences(buffer);
          buffer = remainder;
          for (const s of sentences) turn.queue.push(s.trim());
        }
        // `barge_in` isn't expected in response to an utterance/pause_detected
        // turn; ignored defensively if a future dialog implementation sends one.
      }
      if (!turn.aborted && buffer.trim().length > 0) {
        turn.queue.push(buffer.trim());
      }
      turn.queue.close();
    } catch (err) {
      turn.queue.close(err);
      throw err;
    }
  }

  private async consumeQueue(turn: Turn): Promise<void> {
    for await (const sentence of turn.queue) {
      if (turn.aborted) break;
      turn.currentSentence = sentence;
      await this.speakSentence(sentence, turn);
      turn.currentSentence = null;
    }
  }

  private async speakSentence(sentence: string, turn: Turn): Promise<void> {
    if (turn.aborted) return;
    this.setState("speaking");
    for await (const chunk of this.tts.synthesizeStream(sentence)) {
      if (turn.aborted) break;
      this.output.onAudioChunk(chunk);
    }
    if (!turn.aborted) {
      this.output.onTranscriptDelta({ speaker: "assistant", text: sentence, final: true });
    }
  }

  // ---- Barge-in resolution ---------------------------------------------

  private async resolveInterrupt(turn: Turn): Promise<void> {
    try {
      let behavior: "stop" | "pause" | "finish" = "stop";
      for await (const msg of this.dialog.handle({ type: "interrupt", t: Date.now() })) {
        if (msg.type === "barge_in") behavior = msg.behavior;
        else if (msg.type === "earcon") this.output.onEarcon(msg.sound);
      }

      if (behavior === "stop") {
        this.pendingResume = null;
        this.setState("listening");
        return;
      }

      // "pause" and "finish" both retain the remainder for a possible
      // resume; a true background-continuation for "finish" is a documented
      // future enhancement (see README), not implemented in this pass.
      const remainder = turn.remainder();
      if (remainder.length > 0) {
        this.pendingResume = { sentences: remainder };
        this.setState("paused");
      } else {
        this.pendingResume = null;
        this.setState("listening");
      }
    } catch (err) {
      this.handleError(err);
    }
  }

  // ---- Errors ------------------------------------------------------------

  private handleError(err: unknown): void {
    if (this.currentTurn) this.currentTurn = null;
    this.pendingResume = null;
    this.clearPauseTimer();
    this.output.onEarcon("failed");
    this.setState("listening");
  }

  private setState(state: BridgeState): void {
    this.state = state;
    this.output.onStateChange(state);
  }
}
