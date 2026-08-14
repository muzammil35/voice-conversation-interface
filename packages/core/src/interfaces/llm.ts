import type { Message } from "../types";

export interface LLM {
  respond(messages: Message[]): AsyncIterable<{ text: string }>;
}
