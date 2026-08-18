import type { STT } from "../interfaces/stt";
import type { TTS } from "../interfaces/tts";
import type { Dialog } from "../dialog/dialog";
import type { ToBridge } from "../dialog/protocol";
import type { AudioChunk, AudioStream } from "../types";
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
  /** Phrases in the utterance right after a pause that mean "just wait" —
   * per spec: "'Hold on' pauses", distinct from both resume and cancel. */
  pausePhrases?: string[];
  /** PCM16 mono sample rate (Hz) of the AudioChunk bytes TTS yields — used
   * to pace onAudioChunk emission to roughly real playback speed (see
   * speakSentence/paceForPlayback). Must match whatever the wired TTS
   * adapter actually produces; defaults to this project's pipeline-wide
   * 16kHz (duplicated across packages/server and packages/web rather than
   * imported — see CLAUDE.md). */
  audioSampleRateHz?: number;
  /** Non-lexical filler words that, if the *entire* paused-state utterance
   * consists of nothing but these, get swallowed as a command — not sent to
   * the LLM as a fresh question — instead of falling through to a fresh
   * turn. Deliberately an exact-word allowlist, not a word-count/length
   * heuristic: a length-based cutoff was tried first and had to be
   * reverted — it also swallowed genuine one-word answers like "yes"/"no"
   * with no feedback and no escape (repeating them just got swallowed
   * again, trapping the user in `paused` indefinitely). Matching against
   * real filler tokens instead means any actual word — including a
   * one-word answer — still reaches the fresh-turn fallback normally; only
   * true noise ("um", "blaaah", a stray sound VAD picked up as speech onset)
   * gets caught. Not a precise classifier — the fixed STT interface exposes
   * no confidence score, and this can't catch noise that happens to get
   * transcribed as a real word — but unlike the length heuristic, it can't
   * trap a genuine short reply either. See pausedAutoResumeTimeoutMs for what
   * happens after the swallow. */
  fillerWords?: string[];
  /** How long (ms) of no STT activity while `paused` before automatically
   * resuming the interrupted reply, if nothing meaningful was said in the
   * meantime. Covers two distinct cases: (1) a pure-filler utterance was
   * swallowed (see fillerWords) and nothing followed it, and (2) no
   * transcript event ever arrived at all — real non-lexical noise (a
   * mumble, a stray sound) that Deepgram doesn't recognize as speech-like
   * enough to transcribe as *anything*, not even an interim result. Case 2
   * is why this timer is armed the moment `paused` is entered
   * (`resolveInterrupt`), not only inside `resolvePause` — waiting for an
   * utterance to react to doesn't work when no utterance ever comes.
   * Reset on every STT event received while `paused` (`runSttLoop`), so
   * ongoing activity (even unintelligible activity) keeps extending the
   * window rather than cutting someone off mid-mumble; an explicit "hold
   * on" cancels it outright for an indefinite wait, since that's a
   * deliberate request rather than ambiguous silence. Staying `paused`
   * forever used to be the behavior for both cases — worse UX than just
   * continuing, since prolonged silence after an interrupt most likely
   * means the user didn't actually mean to (or couldn't) follow up. Note
   * this can't make noise the STT provider never transcribed *appear* in
   * the transcript — `onTranscriptDelta` only ever fires for events the STT
   * adapter actually emits — it only prevents the bridge from hanging on
   * that silence forever. */
  pausedAutoResumeTimeoutMs?: number;
}

const DEFAULT_OPTIONS: Required<BridgeOptions> = {
  pauseThresholdMs: 400,
  resumePhrases: ["keep going", "continue", "go on", "go ahead"],
  cancelPhrases: ["cancel", "never mind", "nevermind", "stop", "forget it"],
  pausePhrases: ["hold on", "hold up", "wait", "one sec", "one second", "give me a second"],
  audioSampleRateHz: 16000,
  fillerWords: ["um", "umm", "uh", "uhh", "hmm", "hm", "mm", "mmm", "erm", "huh", "blah", "blaaah"],
  pausedAutoResumeTimeoutMs: 1500,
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
 * barge-in (interrupt()), resume/pause/cancel, and endpointing. Every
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
  // Armed the moment `paused` is entered (resolveInterrupt) and reset on
  // every STT event received while paused (runSttLoop) or filler swallow
  // (resolvePause/isPureFiller) — gives a bounded window of inactivity
  // before just continuing the interrupted reply on its own, covering both
  // "swallowed filler, then silence" and "no transcript event ever arrived
  // at all". See pausedAutoResumeTimeoutMs's doc comment for the full
  // reasoning and why staying paused indefinitely was reverted.
  private pausedAutoResumeTimer: ReturnType<typeof setTimeout> | undefined;
  // Set whenever interrupt() fires but there turns out to be nothing left
  // to actually pause — see interrupt() and resolveInterrupt() for the two
  // cases. This happens because generation/transport frequently outruns
  // real-time playback (documented in CLAUDE.md's known gap): the bridge
  // can finish a whole reply and return to `listening` while the client is
  // still audibly playing buffered audio, so the user's interrupt arrives
  // "too late" from the bridge's point of view even though, to the user,
  // they genuinely just talked over the assistant. Without this flag, the
  // very next utterance ("stop", "hold on") would fall through to
  // processNewTurn() as if it were a real question, and the LLM would
  // reply to being told to stop instead of silently complying.
  private interruptedWithNothingToResume = false;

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
    if (this.state !== "speaking" && this.state !== "thinking") {
      // The bridge already considers the turn fully done (see the flag's
      // doc comment) — nothing to abort, but the next utterance still
      // deserves a chance to be treated as "about that", not a new question.
      this.interruptedWithNothingToResume = true;
      return;
    }
    const turn = this.currentTurn;
    if (!turn) {
      this.interruptedWithNothingToResume = true;
      return;
    }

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
        // Any STT activity at all while paused (even an interim result that
        // never finalizes) counts as "still going" and pushes the
        // auto-resume window back out — see pausedAutoResumeTimeoutMs.
        if (this.state === "paused") this.armPausedAutoResumeTimer();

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
      const staleInterrupt = this.interruptedWithNothingToResume;
      this.interruptedWithNothingToResume = false;
      const normalized = text.trim().toLowerCase();
      if (
        staleInterrupt &&
        (this.matches(normalized, this.options.pausePhrases) ||
          this.matches(normalized, this.options.cancelPhrases))
      ) {
        // See interruptedWithNothingToResume's doc comment: the bridge had
        // already fully finished the turn by the time this interrupt
        // registered, so there's nothing to formally pause or cancel — but
        // this utterance was clearly about the interruption itself, not a
        // real question, so don't send it to the LLM either.
        return;
      }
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
      turn.consumeQueuePromise = this.consumeQueue(turn);
      await Promise.all([this.pullDialog(stream, turn), turn.consumeQueuePromise]);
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
    // Any utterance while paused supersedes a previously-armed auto-resume
    // (e.g. filler, then "hold on" — the explicit request to keep waiting
    // should cancel the timeout, not race it); re-armed below only if this
    // utterance is itself filler.
    this.clearPausedAutoResumeTimer();
    const normalized = text.trim().toLowerCase();

    if (this.matches(normalized, this.options.pausePhrases)) {
      // "Hold on" — stay paused, keep whatever's pending untouched, and
      // don't call the dialog/LLM at all. This is a deliberate silent
      // no-op: the user isn't asking anything yet, just asking for more
      // time before they say resume, cancel, or a genuinely new question.
      return;
    }

    const pending = this.pendingResume;

    // Phrase-list checks run before the filler check below, deliberately:
    // several of these are single words ("stop", "continue"), and must not
    // get shadowed by isPureFiller treating them as noise.
    if (pending && this.matches(normalized, this.options.resumePhrases)) {
      this.pendingResume = null;
      void this.resumeTurn(pending.sentences);
      return;
    }
    if (this.matches(normalized, this.options.cancelPhrases)) {
      this.pendingResume = null;
      this.setState("listening");
      return;
    }

    if (this.isPureFiller(normalized)) {
      // See fillerWords's doc comment — non-lexical noise, not a deliberate
      // new question. pendingResume is deliberately left untouched, exactly
      // like the pausePhrases branch above, so a later legitimate
      // resume/cancel/question still works — but unlike pausePhrases, this
      // isn't an indefinite wait: arm a bounded auto-resume (see
      // pausedAutoResumeTimeoutMs) so noise alone can't strand the reply
      // forever if nothing else follows.
      this.armPausedAutoResumeTimer();
      return;
    }

    this.pendingResume = null;
    void this.processNewTurn(text);
  }

  private isPureFiller(text: string): boolean {
    const words = text.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) return true; // e.g. an empty transcript from a stray VAD trigger
    return words.every((w) => this.options.fillerWords.includes(w));
  }

  private armPausedAutoResumeTimer(): void {
    this.clearPausedAutoResumeTimer();
    this.pausedAutoResumeTimer = setTimeout(() => {
      this.pausedAutoResumeTimer = undefined;
      const pending = this.pendingResume;
      // Guard against anything that happened during the wait (a real
      // resolvePause call already clears this timer at entry, so reaching
      // here means nothing else was said — but re-check state/pendingResume
      // anyway rather than assuming, in case an error reset both mid-wait).
      if (this.state === "paused" && pending) {
        this.pendingResume = null;
        void this.resumeTurn(pending.sentences);
      }
    }, this.options.pausedAutoResumeTimeoutMs);
  }

  private clearPausedAutoResumeTimer(): void {
    if (this.pausedAutoResumeTimer) {
      clearTimeout(this.pausedAutoResumeTimer);
      this.pausedAutoResumeTimer = undefined;
    }
  }

  private async resumeTurn(sentences: string[]): Promise<void> {
    const turn = new Turn();
    this.currentTurn = turn;
    for (const s of sentences) turn.queue.push(s);
    turn.queue.close();
    try {
      turn.consumeQueuePromise = this.consumeQueue(turn);
      await turn.consumeQueuePromise;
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
      if (turn.aborted) {
        turn.collectedRemainder.push(sentence);
        continue;
      }
      await this.speakSentence(sentence, turn);
      if (turn.aborted) {
        // Cut off mid-way through this sentence — replay it from the start
        // on resume rather than trying to splice playback back in mid-word.
        turn.collectedRemainder.push(sentence);
      }
    }
  }

  private async speakSentence(sentence: string, turn: Turn): Promise<void> {
    if (turn.aborted) return;
    this.setState("speaking");
    for await (const chunk of this.tts.synthesizeStream(sentence)) {
      if (turn.aborted) break;
      this.output.onAudioChunk(chunk);
      await this.paceForPlayback(chunk, turn);
    }
    if (!turn.aborted) {
      this.output.onTranscriptDelta({ speaker: "assistant", text: sentence, final: true });
    }
  }

  // Real TTS providers stream bytes as fast as they can generate+transmit
  // them (e.g. ElevenLabs' flash model, optimized for low first-byte
  // latency, not for matching real-time playback speed) — often much faster
  // than the client actually takes to play the audio out loud. Without this,
  // consumeQueue (and therefore currentTurn) finishes and state flips back
  // to "listening" almost as soon as synthesis is done, well before a human
  // has had time to react — so a genuine mid-reply interrupt() almost always
  // lands *after* the bridge already considers the turn over, hits the
  // no-op branch (see interruptedWithNothingToResume's doc comment), and the
  // next utterance gets treated as a fresh turn instead of resumed. Found
  // live: barge-in never reached "paused" at all. Pacing emission to roughly
  // real playback speed keeps "still speaking" honest. Checked in small
  // increments rather than one sleep(fullDuration) so a genuine interrupt()
  // is still noticed promptly instead of waiting out the whole chunk.
  private async paceForPlayback(chunk: AudioChunk, turn: Turn): Promise<void> {
    const bytesPerSample = 2; // PCM16
    const tickMs = 20;
    let remainingMs = (chunk.length / bytesPerSample / this.options.audioSampleRateHz) * 1000;
    while (remainingMs > 0 && !turn.aborted) {
      const wait = Math.min(tickMs, remainingMs);
      await new Promise((resolve) => setTimeout(resolve, wait));
      remainingMs -= wait;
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

      // The dialog round trip above is effectively instant (StubDialog
      // answers synchronously), but consumeQueue's loop is not — it can
      // still be blocked on an already-in-flight TTS chunk read and will
      // emit at least one more onAudioChunk before it notices turn.aborted
      // and stops. Waiting here means "paused"/"listening" — and the
      // client's cue that it's safe to stop treating incoming audio as
      // stale — can never reach the client before that last chunk does.
      try {
        await turn.consumeQueuePromise;
      } catch {
        // A provider error during the aborted turn's tail: processNewTurn
        // (or resumeTurn) is awaiting this same promise and already routes
        // it through handleError (failed earcon, back to listening).
        // Nothing further to resolve here.
        return;
      }

      if (behavior === "stop") {
        this.pendingResume = null;
        this.interruptedWithNothingToResume = true;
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
        // Armed here, not only on a filler swallow inside resolvePause,
        // because the barge-in speech that triggered this interrupt() might
        // never produce any STT event at all (real non-lexical noise —
        // Deepgram doesn't always transcribe a mumble as anything). Waiting
        // for an utterance to react to doesn't work if no utterance ever
        // arrives; see pausedAutoResumeTimeoutMs.
        this.armPausedAutoResumeTimer();
      } else {
        // Nothing left to hold onto — e.g. the interrupt landed right as
        // the last sentence finished. Same "nothing to resume" situation
        // as interrupt() finding no active turn at all (see that flag's
        // doc comment): go straight to listening, but don't let the next
        // utterance be mistaken for a fresh question if it's about this.
        this.pendingResume = null;
        this.interruptedWithNothingToResume = true;
        this.setState("listening");
      }
    } catch (err) {
      this.handleError(err);
    }
  }

  // ---- Errors ------------------------------------------------------------

  private handleError(err: unknown): void {
    // Every pipeline error (STT/LLM/TTS/dialog) funnels through here and was
    // previously swallowed completely silently — the client saw a "failed"
    // earcon and nothing else, with zero server-side trace of what actually
    // broke. Found the hard way: a bad LLM API key produced no visible
    // signal anywhere (transcription kept working since STT is a separate
    // pipeline stage; the LLM call just failed and this reset to listening
    // with no log line to diagnose from). console.error, not a real logger:
    // this is a PoC and core has no logging abstraction of its own — see
    // CLAUDE.md.
    console.error("[bridge] pipeline error:", err);
    if (this.currentTurn) this.currentTurn = null;
    this.pendingResume = null;
    this.clearPauseTimer();
    this.clearPausedAutoResumeTimer();
    this.output.onEarcon("failed");
    this.setState("listening");
  }

  private setState(state: BridgeState): void {
    this.state = state;
    this.output.onStateChange(state);
  }
}
