import type { Dialog } from "./dialog";
import type { FromBridge, ToBridge } from "./protocol";
import type { LLM } from "../interfaces/llm";
import type { Message } from "../types";

export interface StubDialogOptions {
  /** Phrases in the utterance right after a pause that mean "keep going". */
  resumePhrases?: string[];
  /** Phrases in the utterance right after a pause that mean "abandon it". */
  cancelPhrases?: string[];
  /** Phrases in the utterance right after a pause that mean "just wait" —
   * per spec: "'Hold on' pauses", distinct from both resume and cancel. */
  pausePhrases?: string[];
  /** Non-lexical filler words that, if the *entire* barge-in-resolving
   * utterance consists of nothing but these, get treated like "hold on" —
   * not sent to the LLM as a fresh question — instead of falling through to
   * a fresh turn. Deliberately an exact-word allowlist, not a word-count/
   * length heuristic: a length-based cutoff was tried first (in an earlier
   * version of this logic, when it lived in the bridge) and had to be
   * reverted — it also swallowed genuine one-word answers like "yes"/"no"
   * with no feedback and no escape (repeating them just got swallowed
   * again). Matching against real filler tokens instead means any actual
   * word — including a one-word answer — still reaches the fresh-turn
   * fallback normally; only true noise ("um", "blaaah", a stray sound VAD
   * picked up as speech onset) gets caught. Not a precise classifier — the
   * fixed STT interface exposes no confidence score, and this can't catch
   * noise that happens to get transcribed as a real word — but unlike the
   * length heuristic, it can't trap a genuine short reply either. */
  fillerWords?: string[];
}

const DEFAULT_OPTIONS: Required<StubDialogOptions> = {
  resumePhrases: ["keep going", "continue", "go on", "go ahead"],
  cancelPhrases: ["cancel", "never mind", "nevermind", "stop", "forget it"],
  pausePhrases: ["hold on", "hold up", "wait", "one sec", "one second", "give me a second"],
  fillerWords: ["um", "umm", "uh", "uhh", "hmm", "hm", "mm", "mmm", "erm", "huh", "blah", "blaaah"],
};

/**
 * Minimal dialog: forwards each utterance to the LLM and streams its reply
 * back as `say` chunks.
 *
 * Barge-in resolution lives entirely here, not in the bridge — per the
 * fixed protocol, `interrupt` carries no text (it fires the instant speech
 * onset is detected, before there's anything to transcribe, so the only
 * thing it can decide is "pause"). The real decision happens once the next
 * `utterance` arrives with actual words: this class tracks
 * `awaitingBargeInResolution` itself (set on `interrupt`, cleared once
 * resolved) so it knows to interpret the next `utterance` as "about the
 * interruption" rather than a fresh question. That's a deliberate boundary,
 * not an implementation detail: keeping phrase lists like "keep going" out
 * of the bridge means swapping in a different dialog engine doesn't
 * silently inherit this project's specific phrase choices — the bridge
 * only ever sees the outcome (`barge_in: "finish"` to resume the parked
 * reply, or `barge_in: "stop"` plus a fresh `say` for a new turn), never
 * the reasoning. A simple phrase-list stub is enough for this PoC; an
 * LLM-based classifier would close the "noise transcribed as a real word"
 * gap noted on `fillerWords` above, at the cost of latency on exactly the
 * highest-weighted evaluation path (barge-in) — not worth it here.
 */
export class StubDialog implements Dialog {
  private history: Message[] = [];
  private readonly options: Required<StubDialogOptions>;
  private awaitingBargeInResolution = false;

  constructor(
    private llm: LLM,
    options?: StubDialogOptions,
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  async *handle(msg: FromBridge): AsyncIterable<ToBridge> {
    switch (msg.type) {
      case "utterance":
        if (this.awaitingBargeInResolution) {
          yield* this.resolveBargeIn(msg.text);
        } else {
          yield* this.handleUtterance(msg.text);
        }
        return;
      case "pause_detected":
        // Deliberate no-op, not an unused hook: a backchannel reply here
        // (e.g. a quick "mhmm" `say`) was considered and rejected. It would
        // need new plumbing (the bridge currently only forwards `earcon`
        // from this message, not `say`/audio), and more importantly it
        // plays audio back through the speaker while the mic is still
        // actively capturing the user's speech — the exact window where a
        // self-triggered echo (the assistant's own audio misread as user
        // speech onset) is most disruptive, a risk already flagged as
        // unresolved for full assistant replies in CLAUDE.md. Not worth
        // that risk for a cosmetic backchannel given barge-in correctness
        // is the most heavily weighted criterion here.
        return;
      case "interrupt":
        // No text yet — the only sound decision at this point is to pause
        // and wait for the words. See the class doc comment.
        this.awaitingBargeInResolution = true;
        yield { type: "barge_in", behavior: "pause" };
        return;
    }
  }

  /** Resolves a pending barge-in against the next utterance's actual text. */
  private async *resolveBargeIn(text: string): AsyncIterable<ToBridge> {
    const normalized = this.stripPunctuation(text.trim().toLowerCase());

    if (this.matches(normalized, this.options.pausePhrases) || this.isPureFiller(normalized)) {
      // "Hold on", or non-lexical noise — nothing decided yet, stay parked
      // and keep waiting. Deliberately doesn't touch history/LLM.
      yield { type: "barge_in", behavior: "pause" };
      return;
    }

    // Every other outcome resolves the pending barge-in one way or another.
    this.awaitingBargeInResolution = false;

    if (this.matches(normalized, this.options.resumePhrases)) {
      yield { type: "barge_in", behavior: "finish" };
      return;
    }
    if (this.matches(normalized, this.options.cancelPhrases)) {
      // Deliberate abandonment — discard, and don't answer conversationally
      // either (no LLM call): the user asked to stop, not to be told so.
      yield { type: "barge_in", behavior: "stop" };
      return;
    }

    // A genuine new utterance while a reply was parked: discard the old one
    // and answer this normally, as a fresh turn.
    yield { type: "barge_in", behavior: "stop" };
    yield* this.handleUtterance(text);
  }

  private async *handleUtterance(text: string): AsyncIterable<ToBridge> {
    this.history.push({ role: "user", content: text });
    yield { type: "earcon", sound: "accepted" };

    let full = "";
    let firstChunk = true;
    let completed = false;
    try {
      for await (const chunk of this.llm.respond(this.history)) {
        if (firstChunk) {
          yield { type: "earcon", sound: "ready" };
          firstChunk = false;
        }
        full += chunk.text;
        yield { type: "say", text: chunk.text };
      }
      completed = true;
    } finally {
      if (completed && full.length > 0) {
        this.history.push({ role: "assistant", content: full });
      }
    }
  }

  // Exact match against the *whole* (punctuation-stripped) utterance, not a
  // substring check. Found live: "hold on, what about iphones" contains
  // "hold on" as a substring, so a naive `text.includes(p)` matched
  // pausePhrases and silently discarded "what about iphones" -- the actual
  // question -- leaving the bridge parked until the auto-resume timer
  // eventually replayed the *old* interrupted reply instead. A phrase
  // should only resolve the barge-in when it's essentially the entire
  // utterance; real trailing content means the user moved on to something
  // new and this utterance belongs at the fresh-turn fallback instead. The
  // same fix applies uniformly to resumePhrases/cancelPhrases too, since
  // they share this helper and have the identical failure shape (e.g. "keep
  // going, but faster" would otherwise silently drop "but faster").
  private matches(text: string, phrases: string[]): boolean {
    return phrases.includes(text);
  }

  private stripPunctuation(text: string): string {
    return text.replace(/[.,!?;:]+$/g, "").trim();
  }

  private isPureFiller(text: string): boolean {
    const words = text.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) return true; // e.g. an empty transcript from a stray VAD trigger
    return words.every((w) => this.options.fillerWords.includes(w));
  }
}
