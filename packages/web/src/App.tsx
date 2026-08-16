import { useVoiceSession } from "./useVoiceSession";
import { StateIndicator } from "./components/StateIndicator";
import { Transcript } from "./components/Transcript";
import "./App.css";

export default function App() {
  const { connected, state, transcript, error, connect, disconnect } = useVoiceSession();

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
    <div className="app">
      <header className="app-header">
        <h1>Voice Agent</h1>
        <StateIndicator state={state} />
      </header>

      {error && <div className="error-banner">{error}</div>}

      <Transcript lines={transcript} />

      <button className={`session-button ${connected ? "session-button-stop" : ""}`} onClick={handleToggle}>
        {connected ? "End session" : "Start talking"}
      </button>
    </div>
  );
}
