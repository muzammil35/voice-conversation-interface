import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Silero VAD (packages/web/src/useVoiceSession.ts) runs via onnxruntime-web's
// threaded WASM backend, which needs SharedArrayBuffer — only available when
// the page is cross-origin isolated. These headers are what turn that on.
// Same headers need to be set server-side once this is actually deployed
// (see CLAUDE.md's "Next steps" — deployment hasn't happened yet).
const crossOriginIsolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    headers: crossOriginIsolationHeaders,
  },
  preview: {
    headers: crossOriginIsolationHeaders,
  },
});
