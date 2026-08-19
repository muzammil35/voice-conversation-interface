import { useEffect, useRef, useState } from "react";
import { Mic, Sparkles, Waves, X } from "lucide-react";
import { useVoiceSession } from "./useVoiceSession";
import { StateIndicator } from "./components/StateIndicator";
import { VoiceOrb } from "./components/VoiceOrb";
import { Transcript } from "./components/Transcript";
import "./App.css";

export default function App() {
  const { connected, state, transcript, error, connect, disconnect } = useVoiceSession();
  const displayState = connected ? state : "idle";

  // Real elapsed-session clock, not the decorative fake one in the design
  // reference this layout is based on — starts counting the instant a
  // session actually connects, resets when it ends.
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const connectedAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (!connected) {
      connectedAtRef.current = null;
      setElapsedSeconds(0);
      return;
    }
    connectedAtRef.current = Date.now();
    const id = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - (connectedAtRef.current ?? Date.now())) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [connected]);
  const elapsed = `${String(Math.floor(elapsedSeconds / 60)).padStart(2, "0")}:${String(elapsedSeconds % 60).padStart(2, "0")}`;

  const handleToggle = async () => {
    if (connected) {
      disconnect();
      return;
    }
    try {
      await connect();
    } catch (err) {
      console.error(err);
    }
  };

  return (
    <main className="voice-app">
      <div className="noise" aria-hidden="true" />

      <header className="app-header">
        <div className="app-header-brand">
          <div className="brand-mark" aria-hidden="true">
            <Sparkles size={15} strokeWidth={2.5} />
          </div>
          <div>
            <p className="app-eyebrow">Voice workspace</p>
            <h1 className="app-title">Voice Agent</h1>
          </div>
          <span className="status-pill">
            <span className={`status-dot ${connected ? "status-dot-live" : ""}`} />
            {connected ? "Live" : "Idle"}
          </span>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}

      <div className="main-grid">
        <section className="orb-card">
          <VoiceOrb state={displayState} />
          <StateIndicator state={displayState} />

          <div className="orb-card-footer">
            <div className="waveform" aria-hidden="true">
              {Array.from({ length: 32 }).map((_, index) => (
                <span key={index} className={connected ? "wave-active" : ""} style={{ "--i": index } as React.CSSProperties} />
              ))}
            </div>
            <button
              className={`talk-button state-${displayState}`}
              onClick={handleToggle}
              aria-label={connected ? "End session" : "Start talking"}
            >
              {connected ? <X size={20} /> : <Mic size={20} />}
              <span>{connected ? "End session" : "Start talking"}</span>
            </button>
            <p className="session-meta">
              {connected ? (
                <>
                  {elapsed} <span className="session-meta-dot">•</span> Microphone live
                </>
              ) : (
                "Microphone ready"
              )}
            </p>
          </div>
        </section>

        <aside className="transcript-card">
          <div className="transcript-card-head">
            <div>
              <h2 className="transcript-card-title">Live transcript</h2>
              <p className="transcript-card-subtitle">Your conversation, in real time</p>
            </div>
          </div>
          <Transcript lines={transcript} state={displayState} />
        </aside>
      </div>

      <footer className="app-footer">
        <Waves size={13} /> Deepgram <span className="app-footer-sep">→</span> Claude{" "}
        <span className="app-footer-sep">→</span> ElevenLabs
      </footer>
    </main>
  );
}
