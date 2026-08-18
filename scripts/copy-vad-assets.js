// Copies Silero VAD's ONNX model + worklet bundle out of @ricky0123/vad-web's
// own node_modules copy into packages/web/public/vad/, so those two files
// (~2.3MB combined) don't have to live in git at all. Runs as the root
// package.json's "postinstall" script, so it fires after every npm
// install/ci — local dev, Codespaces (postCreateCommand: "npm install"),
// and the Dockerfile's `RUN npm ci` (before `COPY . .`; Docker COPY merges
// rather than replaces, so these survive into the final image).
//
// See packages/web/src/useVoiceSession.ts's note on baseAssetPath/
// onnxWASMBasePath for why these need to be plain static files under
// public/vad/ rather than Vite-bundled `?url` imports.
const fs = require("node:fs");
const path = require("node:path");

const SOURCE_DIR = path.join(
  __dirname,
  "..",
  "node_modules",
  "@ricky0123",
  "vad-web",
  "dist",
);
const DEST_DIR = path.join(
  __dirname,
  "..",
  "packages",
  "web",
  "public",
  "vad",
);

const FILES = ["silero_vad_v5.onnx", "vad.worklet.bundle.min.js"];

fs.mkdirSync(DEST_DIR, { recursive: true });

for (const file of FILES) {
  const src = path.join(SOURCE_DIR, file);
  const dest = path.join(DEST_DIR, file);
  fs.copyFileSync(src, dest);
  console.log(`[copy-vad-assets] ${file} -> packages/web/public/vad/`);
}
