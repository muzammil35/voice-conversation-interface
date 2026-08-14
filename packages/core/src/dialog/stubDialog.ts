import type { Dialog } from "./dialog";
import type { FromBridge, ToBridge } from "./protocol";
import type { LLM } from "../interfaces/llm";
import type { Message } from "../types";

/**
 * Minimal dialog: forwards each utterance to the LLM and streams its reply
 * back as `say` chunks. On interrupt it always answers "pause" — at the
 * moment speech onset is detected there's no transcript yet, so the dialog
 * has nothing to base a stop/finish decision on. The bridge resolves
 * resume vs. cancel vs. fresh-turn once the next utterance's text exists
 * (see Bridge).
 */
export class StubDialog implements Dialog {
  private history: Message[] = [];

  constructor(private llm: LLM) {}

  async *handle(msg: FromBridge): AsyncIterable<ToBridge> {
    switch (msg.type) {
      case "utterance":
        yield* this.handleUtterance(msg.text);
        return;
      case "pause_detected":
        return;
      case "interrupt":
        yield { type: "barge_in", behavior: "pause" };
        return;
    }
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
}
