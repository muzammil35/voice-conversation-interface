import type { BridgeState } from "@voice-agent/core";

interface StateCopy {
  eyebrow: string;
  title: string;
  detail: string;
}

// A visible state label was previously deliberately omitted ("the orb and
// the button's own color/motion now carry that, per-sightedly" — see git
// history) in favor of a hidden aria-live region only. Reversed here: the
// adopted design reference (voice-agent-interface/, a dropped-in styling
// example) makes a large serif state title a centerpiece of the layout, so
// this component now renders that visible copy directly instead of just
// announcing it to screen readers. It still doubles as the aria-live
// region — a visible text change isn't announced on its own without one —
// so there's no separate hidden duplicate anymore.
const COPY: Record<BridgeState, StateCopy> = {
  idle: { eyebrow: "Ready when you are", title: "Tap to talk", detail: "Start a session to begin" },
  listening: { eyebrow: "Listening", title: "Go ahead", detail: "Speak naturally — I'm right here" },
  thinking: { eyebrow: "Thinking", title: "One moment", detail: "Working on a reply" },
  speaking: { eyebrow: "Speaking", title: "In conversation", detail: "You can interrupt any time" },
  paused: { eyebrow: "Paused", title: "Go ahead when ready", detail: 'Say "keep going" or "never mind"' },
};

export function StateIndicator({ state }: { state: BridgeState }) {
  const copy = COPY[state];
  return (
    <div className="state-label" aria-live="polite">
      <span className="state-eyebrow">{copy.eyebrow}</span>
      <h2 className="state-title">{copy.title}</h2>
      <p className="state-detail">{copy.detail}</p>
    </div>
  );
}
