import type { BridgeState } from "@voice-agent/core";

/**
 * The central state visual — the thing users of ChatGPT/Siri/Assistant-style
 * voice UIs actually look at, versus the small text+dot StateIndicator this
 * sits alongside for accessibility/clarity (spec cares about transcript and
 * state clarity, not just vibes). Pure CSS animation, no canvas/WebGL and no
 * new dependency: each BridgeState maps to a class that drives color and
 * motion via App.css's keyframes, so adding a new visual treatment is a CSS
 * change, not a rewrite of this component.
 */
export function VoiceOrb({ state }: { state: BridgeState }) {
  return (
    <div className={`orb orb-${state}`} aria-hidden="true">
      <div className="orb-glow" />
      <div className="orb-ring orb-ring-a" />
      <div className="orb-ring orb-ring-b" />
      <div className="orb-spinner" />
      <div className="orb-core" />
    </div>
  );
}
