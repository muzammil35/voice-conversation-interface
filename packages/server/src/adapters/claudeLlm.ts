import Anthropic from "@anthropic-ai/sdk";
import type { LLM } from "@voice-agent/core";
import type { Message } from "@voice-agent/core";

const MODEL = "claude-haiku-4-5-20251001";

/**
 * Claude Haiku 4.5 — chosen for fast first-token latency, since that's the
 * dominant factor in perceived round-trip responsiveness (see README).
 * System prompt is a constructor param, not part of `Message[]`: the core
 * `Message` type intentionally has no "system" role (see `types.ts`),
 * matching how the Anthropic API actually models it.
 */
export class ClaudeLlm implements LLM {
  private client: Anthropic;

  constructor(apiKey: string, private systemPrompt: string) {
    this.client = new Anthropic({ apiKey });
  }

  async *respond(messages: Message[]): AsyncIterable<{ text: string }> {
    const stream = this.client.messages.stream({
      model: MODEL,
      max_tokens: 1024,
      system: this.systemPrompt,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { text: event.delta.text };
      }
    }
  }
}
