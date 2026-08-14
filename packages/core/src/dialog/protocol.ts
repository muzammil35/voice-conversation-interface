// Bridge -> dialog
export type FromBridge =
  | { type: "utterance"; text: string; t: number }
  | { type: "pause_detected"; t: number }
  | { type: "interrupt"; t: number };

// Dialog -> bridge
export type ToBridge =
  | { type: "say"; text: string }
  | { type: "earcon"; sound: "listening" | "accepted" | "ready" | "failed" }
  | { type: "barge_in"; behavior: "stop" | "pause" | "finish" };
