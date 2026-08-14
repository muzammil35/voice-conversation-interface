import { AsyncQueue } from "./asyncQueue";

/**
 * Mutable state for one in-flight assistant reply. `aborted` is the flag
 * every loop touching this turn checks before doing more work; setting it
 * is what makes interrupt() take effect on the next chunk instead of
 * waiting for the current sentence to finish.
 */
export class Turn {
  aborted = false;
  currentSentence: string | null = null;
  readonly queue = new AsyncQueue<string>();

  /** Unspoken remainder at the moment of interruption: the sentence that
   * was cut off (replayed from its start on resume) plus anything still
   * queued behind it. */
  remainder(): string[] {
    const queued = this.queue.drainRemaining();
    return this.currentSentence ? [this.currentSentence, ...queued] : queued;
  }
}
