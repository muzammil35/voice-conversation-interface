import type { BridgeState } from "@voice-agent/core";

/**
 * The central state visual — the thing users of ChatGPT/Siri/Assistant-style
 * voice UIs actually look at, versus the small text StateIndicator this sits
 * alongside for accessibility/clarity (spec cares about transcript and state
 * clarity, not just vibes). Pure CSS animation, no canvas/WebGL and no new
 * rendering dependency: each BridgeState maps to a class that drives color
 * and motion via App.css's keyframes, so adding a new visual treatment is a
 * CSS change, not a rewrite of this component. Visual treatment (3D grid
 * floor, halo blur, orbiting rings, glass core with a shine/spark highlight)
 * follows the adopted design reference (voice-agent-interface/) — all
 * decorative layers below are `aria-hidden`, real state changes are
 * announced through StateIndicator's visible + aria-live text instead.
 */
export function VoiceOrb({ state }: { state: BridgeState }) {
  return (
    <div className={`orb-stage state-${state}`}>
      <div className="orb-grid" aria-hidden="true" />
      <div className="orb-halo halo-one" aria-hidden="true" />
      <div className="orb-halo halo-two" aria-hidden="true" />
      <div className="orb-ring ring-one" aria-hidden="true" />
      <div className="orb-ring ring-two" aria-hidden="true" />
      <div className="orb-core" aria-hidden="true">
        <div className="orb-shine" />
        <div className="orb-spark" />
      </div>
    </div>
  );
}
