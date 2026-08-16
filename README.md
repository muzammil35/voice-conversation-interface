# Voice Agent

A browser-based, hands-free voice assistant. You start a session, talk, and the assistant talks
back — streamed both directions, with barge-in as the centerpiece: the moment you start talking
over it, its audio stops immediately, no tail, and it works out whether to resume or abandon what
it was saying.

This is a take-home proof of concept, not a production system. The full assignment spec is in
[`docs/assignment-spec.md`](docs/assignment-spec.md).

## Architecture

```
packages/
  core/     The reusable voice loop. Zero provider dependencies — pure interfaces + state machine.
  server/   WebSocket host. Real provider adapters implementing core's interfaces, wired into a
            Bridge per connection.
  web/      React client. Mic capture, playback, transcript UI, client-side VAD, earcons.
```

**`packages/core`** is the actual centerpiece: `Bridge`, a state machine
(`idle -> listening -> thinking -> speaking -> (paused | listening)`) that orchestrates STT → a
pluggable `Dialog` → LLM → TTS, entirely in terms of three fixed interfaces:

```ts
interface STT { transcribeStream(audio: AudioStream): AsyncIterable<{ text: string; final: boolean }>; }
interface LLM { respond(messages: Message[]): AsyncIterable<{ text: string }>; }
interface TTS { synthesizeStream(text: string): AsyncIterable<AudioChunk>; }
```

The bridge never imports a provider SDK. It talks to a `Dialog` over a fixed protocol
(`FromBridge`/`ToBridge`) so a smarter decision engine could replace the shipped `StubDialog`
without the bridge changing at all. `packages/core` has no Node or browser dependency — it's pure
TypeScript, which is what lets `packages/server` (Node) and `packages/web` (browser) both build on
top of it and lets tests run entirely against scripted fakes, no live audio or paid API calls
required.

**`packages/server`** wires one real (or fake, if no key is configured) `Bridge` per WebSocket
connection. Binary WS frames carry raw PCM16 audio in both directions; JSON text frames carry
state/transcript/earcon/error messages down and `interrupt` up. See
[`packages/server/README.md`](packages/server/README.md) *(TODO if not yet written — see
`packages/server/src/config.ts` and `src/wireProtocol.ts` in the meantime)* for the adapter and
wire-protocol details.

**`packages/web`** captures mic audio through an `AudioWorklet`, downsamples it to 16kHz PCM16,
streams it over the WebSocket, and plays incoming TTS audio through a second `AudioWorklet` whose
job is specifically to make barge-in *feel* instant: a local energy-based VAD flushes the playback
ring buffer the moment it detects sustained speech onset, without waiting on a server round trip.

## Barge-in: how the latency guarantee actually works

Two independent things have to happen fast, and they're deliberately decoupled:

1. **Audio has to stop playing, client-side, immediately.** This never touches the network. The
   client's local VAD (energy over ~150ms of mic input) flushes the playback `AudioWorklet`'s ring
   buffer directly — the next render quantum (≤~2.7ms) is silent. See
   `packages/web/public/worklets/playback-processor.js`.
2. **The bridge's state machine has to catch up.** `Bridge.interrupt()` (packages/core) is
   synchronous and sets `turn.aborted = true` before doing anything else — every loop that could
   still be sending audio (`pullDialog`, `consumeQueue`, `speakSentence`) checks that flag before
   its next chunk, so server-side emission stops within one chunk, not at the end of the sentence.
   This happens over the network (client sends `{type:"interrupt"}`) and is what stops the pipeline
   from *generating* more audio — it doesn't gate the audible cutoff, which already happened
   locally.

**Latency target:** under ~300ms from speech onset to silence, dominated by the VAD's ~150ms
sustained-onset window (tuned to avoid false triggers on coughs/clicks) plus a few chunks of mic
buffering. *(Not yet measured against real providers — no keys configured yet. Update this section
with actual numbers once measured.)*

## Setup

### Prerequisites

- Node.js 20+
- npm (workspaces)

### Install

```bash
npm install
```

### Provider keys (optional — everything runs with fakes if you skip this)

```bash
cp packages/server/.env.example packages/server/.env
# fill in whichever of these you have — anything left blank falls back to a
# scripted fake for that stage, so the system always runs end-to-end:
#   DEEPGRAM_API_KEY=
#   ANTHROPIC_API_KEY=
#   ELEVENLABS_API_KEY=
#   ELEVENLABS_VOICE_ID=   (optional, defaults to a premade voice)
```

### Run locally

```bash
npm run dev
```

This starts the WS server on `:8080` and the Vite dev server on `:5173` concurrently. Open
`http://localhost:5173`, click "Start talking," grant mic permission, and talk. (Mic access works
on `localhost` without HTTPS; a real deployment needs HTTPS — see Deployment below.)

Run them individually if you'd rather see separate logs:

```bash
npm run dev:server
npm run dev:web
```

### Tests

```bash
npm test           # packages/core control-flow tests (vitest, all against fakes)
npm run typecheck   # all three packages
```

`packages/core`'s test suite is the meaningful automated coverage for this project: barge-in
stopping mid-sentence, resume-after-pause replaying the correct remainder, fresh-turn abandoning
the old reply, endpointing waiting through a mid-utterance pause, sustained silence not triggering
a spurious reply, simultaneous user/assistant start not deadlocking, and a provider hiccup
surfacing the `failed` earcon instead of hanging — all against scripted fakes (`FakeStt`, `FakeLlm`,
`FakeTts`), no live audio or paid API calls. `packages/server` and `packages/web` don't currently
have their own automated tests — they're thin, mostly-imperative wiring around the tested core; see
each package's section above for what's been manually verified instead.

### GitHub Codespaces

*(TODO: add a `.devcontainer` config, or confirm the repo runs as-is in a stock Codespace, and
update this section with the actual steps once verified.)*

## Deployment

Target: Fly.io (long-lived WebSocket support, free HTTPS). *(TODO: not yet deployed — see
`CLAUDE.md` next steps.)*

## Design decisions and known gaps

The full reasoning behind the interesting decisions — the dialog protocol's design, why interrupt
resolution happens fire-and-forget, sentence-chunked TTS pipelining, the client/server VAD split
above — lives in code comments at the point of the decision, not duplicated here. `CLAUDE.md` at
the repo root tracks current project state and open items, including one known, deliberately
deferred gap: an interrupted reply can occasionally truncate rather than fully resume on "keep
going" (see `CLAUDE.md`'s "Known gap" section for the mechanism and the two fixes under
consideration).
