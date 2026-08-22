import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { Bridge, StubDialog } from "@voice-agent/core";
import { createPipeline } from "./config";
import { audioStreamFromWs } from "./audioStreamFromWs";
import { WsBridgeOutput } from "./wsBridgeOutput";
import { parseClientMessage } from "./wireProtocol";
import { serveStatic } from "./staticFiles";
import { SAMPLE_RATE } from "./constants";

const PORT = Number(process.env.PORT ?? 8080);

const httpServer = createServer((req, res) => {
  // Silero VAD (packages/web/src/useVoiceSession.ts) loads onnxruntime-web's
  // "-threaded" WASM build, which declares its WebAssembly.Memory as shared
  // at compile time — browsers only allow instantiating that at all when
  // the page is cross-origin isolated, regardless of ort.env.wasm.numThreads
  // (that setting only controls whether *more* threads get spawned, not
  // whether the shared-memory import itself is legal to instantiate). Vite's
  // dev server already sets these (see packages/web/vite.config.ts); this is
  // the same headers, needed here too since nothing else serves the built
  // app in production. Missing this doesn't crash the page — Silero's own
  // init failure is caught and logged, non-fatal — it just silently
  // disables client-side barge-in detection entirely, which is easy to miss
  // without testing an actual deploy end-to-end (found exactly that way).
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");

  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }
  // Only GET/HEAD ever reach here for real page/asset loads; anything else
  // (and any path with no matching file/build present) falls through to
  // the 404 below rather than serving index.html for e.g. a stray POST.
  if ((req.method === "GET" || req.method === "HEAD") && serveStatic(req, res)) return;
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

wss.on("connection", (ws: WebSocket) => {
  const { stt, llm, tts } = createPipeline();
  const dialog = new StubDialog(llm);
  const output = new WsBridgeOutput(ws);
  const bridge = new Bridge({ stt, tts, dialog, output, options: { audioSampleRateHz: SAMPLE_RATE } });

  ws.on("message", (data, isBinary) => {
    if (isBinary) return; // audio frames are consumed by audioStreamFromWs below
    const msg = parseClientMessage(data.toString());
    if (msg?.type === "interrupt") bridge.interrupt();
    else if (msg?.type === "played") output.onPlayedAck(msg.seq);
  });

  // Not awaited: start() only resolves when the session's audio stream
  // ends (socket close), and this handler must return immediately so the
  // "message" listener above stays live to receive barge-in interrupts.
  void bridge.start(audioStreamFromWs(ws)).catch((err) => {
    console.error("[bridge] session ended with error:", err);
  });
});

httpServer.listen(PORT, () => {
  console.log(`voice-agent server listening on :${PORT} (ws path: /ws)`);
});
