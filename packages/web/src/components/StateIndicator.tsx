import type { BridgeState } from "@voice-agent/core";

const LABELS: Record<BridgeState, string> = {
  idle: "Idle",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
  paused: "Paused — say \"keep going\" or \"never mind\"",
};

export function StateIndicator({ state }: { state: BridgeState }) {
  return (
    <div className={`state-indicator state-${state}`}>
      <span className="state-dot" />
      {LABELS[state]}
    </div>
  );
}
