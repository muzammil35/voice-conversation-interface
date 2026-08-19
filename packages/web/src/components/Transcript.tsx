import { useEffect, useRef } from "react";
import type { BridgeState } from "@voice-agent/core";
import type { TranscriptLine } from "../transcript";

export function Transcript({ lines, state }: { lines: TranscriptLine[]; state: BridgeState }) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [lines]);

  return (
    <div className="transcript">
      {lines.length === 0 && (
        <div className="transcript-empty">
          <MicGlyph className="transcript-empty-icon" />
          <span className="transcript-empty-text">Start a session and say something — your conversation shows up here.</span>
        </div>
      )}
      {lines.map((line) => (
        <div key={line.id} className={`transcript-line ${line.speaker}`}>
          <div className="transcript-line-head">
            <span className="speaker-icon">{line.speaker === "assistant" ? <SparkGlyph /> : "you"}</span>
            <span className="transcript-speaker">{line.speaker === "user" ? "You" : "Assistant"}</span>
          </div>
          <p className="transcript-text">
            {line.text}
            {!line.final && <span className="transcript-cursor" />}
          </p>
        </div>
      ))}
      {state === "listening" && (
        <div className="transcript-activity">
          <span className="listening-bars">
            <i />
            <i />
            <i />
          </span>
          Listening for your voice…
        </div>
      )}
      {(state === "speaking" || state === "thinking") && (
        <div className="transcript-activity">
          <SparkGlyph className="transcript-activity-pulse" />
          {state === "thinking" ? "Working on a reply…" : "Assistant is responding…"}
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}

function SparkGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} width="11" height="11" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M12 2.5 14 9l6.5 2-6.5 2-2 6.5-2-6.5-6.5-2L10 9l2-6.5Z"
        fill="currentColor"
      />
    </svg>
  );
}

function MicGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} width="30" height="30" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M12 15a3.5 3.5 0 0 0 3.5-3.5v-5a3.5 3.5 0 0 0-7 0v5A3.5 3.5 0 0 0 12 15Z"
        fill="currentColor"
      />
      <path
        d="M6.5 11.5a.75.75 0 0 0-1.5 0 7 7 0 0 0 6.25 6.96V21a.75.75 0 0 0 1.5 0v-2.54a7 7 0 0 0 6.25-6.96.75.75 0 0 0-1.5 0 5.5 5.5 0 0 1-11 0Z"
        fill="currentColor"
      />
    </svg>
  );
}
