import { useEffect, useRef } from "react";
import type { TranscriptLine } from "../transcript";

export function Transcript({ lines }: { lines: TranscriptLine[] }) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [lines]);

  return (
    <div className="transcript">
      {lines.length === 0 && <p className="transcript-empty">Start a session and say something.</p>}
      {lines.map((line) => (
        <div key={line.id} className={`transcript-line transcript-${line.speaker}`}>
          <span className="transcript-speaker">{line.speaker === "user" ? "You" : "Assistant"}</span>
          <span className="transcript-text">
            {line.text}
            {!line.final && <span className="transcript-cursor" />}
          </span>
        </div>
      ))}
      <div ref={endRef} />
    </div>
  );
}
