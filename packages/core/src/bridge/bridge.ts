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
  /** PCM16 mono sample rate (Hz) of the AudioChunk bytes TTS yields — used
   * to pace onAudioChunk emission to roughly real playback speed (see
   * speakSentence/paceForPlayback). Must match whatever the wired TTS
   * adapter actually produces; defaults to this project's pipeline-wide
   * 16kHz (duplicated across packages/server and packages/web rather than
   * imported — see CLAUDE.md). */
  audioSampleRateHz?: number;
  /** How long (ms) of no STT activity while `paused` before automatically
   * resuming the interrupted reply, if the dialog hasn't reached a
   * finish/stop decision in the meantime. Covers two distinct cases: (1)
   * the dialog answered `barge_in: "pause"` (its own call — e.g. an
   * exact-phrase "hold on" match, or non-lexical filler like "um" — see
   * StubDialog) and nothing decisive followed, and (2) no transcript event
   * ever arrived at all — real non-lexical noise (a mumble, a stray sound)
   * that Deepgram doesn't recognize as speech-like enough to transcribe as
   * *anything*, not even an interim result. Case 2 is why this timer is
   * armed the moment `paused` is entered (`resolveInterrupt`), not only
   * after an `applyBargeInDecision` "pause" outcome — waiting for an
   * utterance to react to doesn't work when no utterance ever comes.
   * Reset on every STT event received while `paused` (`runSttLoop`), so
   * ongoing activity (even unintelligible activity) keeps extending the
   * window rather than cutting someone off mid-mumble. Deliberately
   * re-armed for *every* dialog "pause" outcome, including an explicit
   * "hold on" — the bridge has no visibility into *why* the dialog said
   * "pause" (that reasoning now lives entirely in the dialog, see
   * CLAUDE.md/the grader clarification this file's git history reflects),
   * so it can't distinguish "deliberately wants to wait" from "swallowed
   * noise" the way an earlier version of this code did when the phrase
   * lists still lived here. A documented simplification, not an oversight:
   * the fixed `ToBridge` protocol has no field to carry "how long to wait,"
   * so a bounded wait for every "pause" outcome is the option available
   * within it. Staying `paused` forever used to be the behavior — worse
   * UX than just continuing, since prolonged silence after an interrupt
   * most likely means the user didn't actually mean to (or couldn't)
   * follow up. Note this can't make noise the STT provider never
   * transcribed *appear* in the transcript — `onTranscriptDelta` only ever
   * fires for events the STT adapter actually emits — it only prevents the
   * bridge from hanging on that silence forever.
   *
   * **Default value note**: this used to be 1500ms, tuned back when it only
   * covered the "swallowed filler noise" case (a short bound was fine —
   * noise resolving itself quickly is a reasonable default). Once this
   * timer started also covering an *explicit* "hold on" (see above — the
   * bridge can't tell the two apart anymore), 1500ms was found live to feel
   * like the assistant barely paused before barreling on anyway, not like
   * it was waiting for you. Raised to 8000ms — long enough that a genuine
   * "give me a second to think" doesn't get cut off, short enough that a
   * user who trails off mid-conversation and never comes back doesn't hang
   * the session indefinitely. */
  pausedAutoResumeTimeoutMs?: number;
}

const DEFAULT_OPTIONS: Required<BridgeOptions> = {
  pauseThresholdMs: 400,
  audioSampleRateHz: 16000,
  pausedAutoResumeTimeoutMs: 8000,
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
  // Armed the moment `paused` is entered (resolveInterrupt), reset on every
  // STT event received while paused (runSttLoop), and re-armed whenever the
  // dialog resolves an utterance with a "pause" outcome
  // (applyBargeInDecision) — gives a bounded window of inactivity before
  // just continuing the interrupted reply on its own. See
  // pausedAutoResumeTimeoutMs's doc comment for the full reasoning and why
  // staying paused indefinitely was reverted.
  private pausedAutoResumeTimer: ReturnType<typeof setTimeout> | undefined;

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
    const turn = this.state === "speaking" || this.state === "thinking" ? this.currentTurn : null;
    if (!turn) {
      // The bridge already considers the turn fully done — generation/
      // transport routinely outruns real-time playback (see CLAUDE.md's
      // known gap), so it can finish a whole reply and return to
      // `listening` while the client is still audibly playing buffered
      // audio, and the user's interrupt arrives "too late" from the
      // bridge's point of view even though, to the user, they genuinely
      // just talked over the assistant. Nothing to abort turn-wise, but the
      // dialog still needs to know an interrupt happened so it can
      // correctly interpret the next utterance as "about that" rather than
      // a fresh question — that decision (and the bookkeeping behind it)
      // belongs entirely to the dialog now, not the bridge (see
      // notifyInterruptWithNothingToResume).
      void this.notifyInterruptWithNothingToResume();
      return;
    }

    turn.markAborted();
    this.currentTurn = null;
    this.clearPauseTimer();
    void this.resolveInterrupt(turn);
  }

  private async notifyInterruptWithNothingToResume(): Promise<void> {
    try {
      for await (const msg of this.dialog.handle({ type: "interrupt", t: Date.now() })) {
        if (msg.type === "earcon") this.output.onEarcon(msg.sound);
        // barge_in is ignored here — there's no live turn to pause/stop/
        // finish, so the only thing this round trip needs to accomplish is
        // letting the dialog update its own internal bookkeeping.
      }
    } catch (err) {
      this.handleError(err);
    }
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
  //
  // The bridge is deliberately dumb here: every finalized utterance, in
  // either `listening` or `paused` state, gets forwarded to the dialog as
  // the same `{type: "utterance"}` message and the bridge just executes
  // whatever the dialog's response stream says to do. Whether this
  // utterance is actually "about" a pending barge-in (vs. an ordinary fresh
  // question) is bookkeeping the dialog owns internally — it already knows
  // whether it answered "pause" to a prior `interrupt` and hasn't resolved
  // it yet (see StubDialog). The bridge only ever sees the *outcome*: a
  // leading `barge_in` message (finish/pause/stop) if this utterance is
  // resolving a barge-in, or none at all for an ordinary reply. Keeping the
  // "keep going"/"hold on"/filler-word logic out of this file is the whole
  // point — swapping in a different dialog engine must not silently inherit
  // this project's specific phrase choices.

  private handleUserUtterance(text: string): void {
    if (this.state === "listening" || this.state === "paused") {
      void this.dispatchUtterance(text);
    }
    // thinking/speaking: real barge-in comes through interrupt() (VAD), not
    // through STT finals arriving mid-reply, so we've already recorded the
    // transcript above and there's nothing further to do here.
  }

  private async dispatchUtterance(text: string): Promise<void> {
    if (this.state === "paused") {
      // Any utterance while paused supersedes a previously-armed
      // auto-resume — the dialog is about to give a fresh answer (even if
      // that answer turns out to be "still pause"), so let it decide
      // whether/when to re-arm rather than racing the old timer.
      this.clearPausedAutoResumeTimer();
    }
    // Deliberately not flipping to "thinking" here: until the dialog's
    // first response message is inspected below, this utterance might
    // still turn out to be swallowed entirely (e.g. "stop" arriving right
    // as interrupt() found nothing left to abort) rather than becoming a
    // real turn — runTurn sets "thinking" once that's actually decided.

    const iterator = this.dialog.handle({ type: "utterance", text, t: Date.now() })[Symbol.asyncIterator]();
    const first = await iterator.next();

    if (!first.done && first.value.type === "barge_in") {
      await this.applyBargeInDecision(first.value.behavior, iterator);
      return;
    }

    // No leading `barge_in`: an ordinary reply (the dialog wasn't resolving
    // a pending barge-in). Run it as a fresh turn, replaying `first` (already
    // pulled off the iterator above) back into the pipeline.
    await this.runTurn(iterator, first);
  }

  /** Handles the dialog's answer to a barge-in resolution — see the
   * `handle` doc comment on `Dialog`/protocol.ts's `ToBridge` for the
   * contract: `finish` resumes the parked reply as-is, `pause` means stay
   * parked, and `stop` discards it, optionally followed (in the same
   * response stream) by `say`/`earcon` chunks constituting a fresh reply. */
  private async applyBargeInDecision(
    behavior: "stop" | "pause" | "finish",
    iterator: AsyncIterator<ToBridge>,
  ): Promise<void> {
    if (behavior === "finish") {
      const pending = this.pendingResume;
      this.pendingResume = null;
      if (pending) {
        void this.resumeTurn(pending.sentences);
      } else {
        // Nothing was actually parked (e.g. interrupt() landed after the
        // bridge already finished the turn — see interrupt()'s no-live-turn
        // branch) — silently settle back to listening, there's nothing to
        // replay.
        this.setState("listening");
      }
      return;
    }

    if (behavior === "pause") {
      // Stay paused; whatever's held remains untouched. Re-arm the bounded
      // auto-resume safety net (see pausedAutoResumeTimeoutMs's doc comment
      // for why this can't distinguish an explicit "wait" from swallowed
      // noise, and re-arms for both).
      this.setState("paused");
      this.armPausedAutoResumeTimer();
      return;
    }

    // "stop": discard whatever was parked. Anything further in this same
    // response stream is this utterance's own fresh reply.
    this.pendingResume = null;
    const first = await iterator.next();
    if (first.done) {
      // A pure cancel — the dialog chose to discard with nothing further to
      // say (e.g. "never mind").
      this.setState("listening");
      return;
    }
    await this.runTurn(iterator, first);
  }

  private armPausedAutoResumeTimer(): void {
    this.clearPausedAutoResumeTimer();
    this.pausedAutoResumeTimer = setTimeout(() => {
      this.pausedAutoResumeTimer = undefined;
      const pending = this.pendingResume;
      // Guard against anything that happened during the wait (a real
      // dispatchUtterance call already clears this timer at entry, so
      // reaching here means nothing else was said — but re-check
      // state/pendingResume anyway rather than assuming, in case an error
      // reset both mid-wait).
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
      turn.markAborted();
      this.handleError(err);
    }
  }

  private async runTurn(iterator: AsyncIterator<ToBridge>, first: IteratorResult<ToBridge>): Promise<void> {
    this.setState("thinking");
    const turn = new Turn();
    this.currentTurn = turn;
    try {
      turn.consumeQueuePromise = this.consumeQueue(turn);
      await Promise.all([this.pullDialog(iterator, turn, first), turn.consumeQueuePromise]);
      if (this.currentTurn === turn) {
        this.currentTurn = null;
        if (!turn.aborted) this.setState("listening");
      }
    } catch (err) {
      if (this.currentTurn === turn) this.currentTurn = null;
      turn.markAborted();
      this.handleError(err);
    }
  }

  // ---- Dialog -> sentence queue -> TTS pipeline -----------------------

  private async pullDialog(
    iterator: AsyncIterator<ToBridge>,
    turn: Turn,
    first?: IteratorResult<ToBridge>,
  ): Promise<void> {
    let buffer = "";
    try {
      let result = first ?? (await iterator.next());
      while (!result.done) {
        if (turn.aborted) break;
        const msg = result.value;
        if (msg.type === "earcon") {
          this.output.onEarcon(msg.sound);
        } else if (msg.type === "say") {
          buffer += msg.text;
          this.output.onTranscriptDelta({ speaker: "assistant", text: msg.text, final: false });
          const { sentences, remainder } = extractSentences(buffer);
          buffer = remainder;
          for (const s of sentences) turn.queue.push(s.trim());
        }
        // A stray `barge_in` mid-stream isn't expected here (it's only
        // meaningful as the leading message of an utterance response — see
        // dispatchUtterance); ignored defensively if a dialog sends one.
        result = await iterator.next();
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
      const seq = this.output.onAudioChunk(chunk);
      await this.paceForPlayback(chunk, seq, turn);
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
  // no-op branch (see interrupt()'s no-live-turn branch), and the next
  // utterance gets treated as a fresh turn instead of resumed. Found
  // live: barge-in never reached "paused" at all.
  //
  // This used to be a plain sleep computed from the chunk's byte length — an
  // *estimate* of playback duration that assumed zero network/queueing
  // delay. Replaced with a real acknowledgement from the client
  // (BridgeOutput.waitForPlayback, backed by the playback worklet's own
  // "played" message — see useVoiceSession.ts) so "still speaking" tracks
  // when the audio was actually heard, not just how long it theoretically
  // should have taken. The byte-length estimate isn't gone: it's still
  // passed as waitForPlayback's timeout ceiling, a safety net for an
  // implementation with no ack channel at all (RecordingOutput in tests) or
  // a dropped ack (a connection hiccup) — but how much slack (if any) to add
  // on top of it before actually giving up is an implementation concern, not
  // this file's: WsBridgeOutput pads it for real network/queueing delay,
  // while RecordingOutput in tests deliberately doesn't, so this estimate
  // still paces tests exactly as the old plain sleep did. Raced against
  // turn.whenAborted() rather than polled in ticks (the old approach) so a
  // genuine interrupt() is noticed the instant it happens, not on the next
  // tick.
  private async paceForPlayback(chunk: AudioChunk, seq: number, turn: Turn): Promise<void> {
    if (turn.aborted) return;
    const bytesPerSample = 2; // PCM16
    const estimatedMs = (chunk.length / bytesPerSample / this.options.audioSampleRateHz) * 1000;
    await Promise.race([this.output.waitForPlayback(seq, estimatedMs), turn.whenAborted()]);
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
        // A provider error during the aborted turn's tail: runTurn (or
        // resumeTurn) is awaiting this same promise and already routes it
        // through handleError (failed earcon, back to listening). Nothing
        // further to resolve here.
        return;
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
        // Armed here, not only on a "pause" outcome from applyBargeInDecision,
        // because the barge-in speech that triggered this interrupt() might
        // never produce any STT event at all (real non-lexical noise —
        // Deepgram doesn't always transcribe a mumble as anything). Waiting
        // for an utterance to react to doesn't work if no utterance ever
        // arrives; see pausedAutoResumeTimeoutMs.
        this.armPausedAutoResumeTimer();
      } else {
        // Nothing left to hold onto — e.g. the interrupt landed right as
        // the last sentence finished. Same "nothing to resume" situation as
        // interrupt() finding no active turn at all: go straight to
        // listening. The dialog already knows (from this very "interrupt"
        // round trip) that a barge-in happened, so the next utterance is
        // still interpreted correctly even though there's nothing here to
        // hold onto.
        this.pendingResume = null;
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
