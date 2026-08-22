import { AsyncQueue } from "./asyncQueue";

/**
 * Mutable state for one in-flight assistant reply. `aborted` is the flag
 * every loop touching this turn checks before doing more work; setting it
 * is what makes interrupt() take effect on the next chunk instead of
 * waiting for the current sentence to finish.
 *
 * `collectedRemainder` is populated by consumeQueue itself as it notices
 * the abort (the cut-off sentence, replayed from its start on resume, plus
 * anything still queued behind it) rather than read from live mutable
 * state after the fact — see Bridge.consumeQueue. `consumeQueuePromise` is
 * the handle Bridge.resolveInterrupt awaits before doing anything with the
 * turn: consumeQueue's loop is what actually stops calling onAudioChunk,
 * and it does so on its own schedule (bounded by whatever TTS chunk read
 * it's currently blocked on), independent of and slower than the
 * dialog round trip resolveInterrupt otherwise races ahead on. Without
 * that synchronization, "paused"/"listening" can reach the client before
 * the last already-in-flight audio chunk does.
 */
export class Turn {
  aborted = false;
  readonly queue = new AsyncQueue<string>();
  readonly collectedRemainder: string[] = [];
  consumeQueuePromise: Promise<void> = Promise.resolve();

  private abortWaiters: (() => void)[] = [];

  remainder(): string[] {
    return this.collectedRemainder;
  }

  /** Sets `aborted` and wakes anything waiting on `whenAborted()` — the
   * single mutator for this flag so a waiter (see Bridge.paceForPlayback)
   * can never be left hanging on a turn that was aborted via a direct
   * field write instead. */
  markAborted(): void {
    this.aborted = true;
    const waiters = this.abortWaiters;
    this.abortWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Resolves the instant this turn is aborted — already-resolved
   * immediately if it's aborted now. Used to race against a bounded wait
   * (e.g. BridgeOutput.waitForPlayback) so an interrupt is noticed the
   * moment it happens rather than only after that wait's own timeout. */
  whenAborted(): Promise<void> {
    if (this.aborted) return Promise.resolve();
    return new Promise((resolve) => this.abortWaiters.push(resolve));
  }
}
