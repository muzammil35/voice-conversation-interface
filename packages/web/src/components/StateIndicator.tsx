import type { BridgeState } from "@voice-agent/core";

const LABELS: Record<BridgeState, string> = {
  idle: "Idle",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
  paused: "Paused — say \"keep going\" or \"never mind\"",
};

export function StateIndicator({ state, visuallyHidden }: { state: BridgeState; visuallyHidden?: boolean }) {
  // The orb + the call button's own color/motion are the visual state
  // signal now (no on-screen dot or text). `visuallyHidden` keeps this as
  // an aria-live region instead of removing it outright — state changes
  // are real information a screen reader user still needs, not just
  // decoration, even though sighted users get it from color/motion alone.
  return (
    <div
      className={visuallyHidden ? "sr-only" : `state-indicator state-${state}`}
      aria-live={visuallyHidden ? "polite" : undefined}
    >
      {LABELS[state]}
    </div>
  );
}
