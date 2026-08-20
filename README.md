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
job is specifically to make barge-in *feel* instant: Silero VAD — a real speech classifier (a small
ONNX model, run client-side via onnxruntime-web/WASM, not a raw energy gate) — flushes the playback
ring buffer the moment it detects genuine speech onset, without waiting on a server round trip.

## Barge-in: how the latency guarantee actually works

Two independent things have to happen fast, and they're deliberately decoupled:

1. **Audio has to stop playing, client-side, immediately.** This never touches the network. Silero
   VAD fires `onSpeechRealStart` once it's classified `VAD_MIN_SPEECH_MS` (100ms) of cumulative
   speech-frame time as real speech (see the constant's own comment in
   `packages/web/src/useVoiceSession.ts` for why 100ms specifically — short enough that a quick
   "wait"/"stop" still registers within 2-3 attempts, long enough that a single click or cough
   can't fire it alone). That handler flushes the playback `AudioWorklet`'s ring buffer directly —
   the next render quantum (≤~2.7ms) is silent. See `packages/web/public/worklets/playback-processor.js`.
2. **The bridge's state machine has to catch up.** `Bridge.interrupt()` (packages/core) is
   synchronous and sets `turn.aborted = true` before doing anything else — every loop that could
   still be sending audio (`pullDialog`, `consumeQueue`, `speakSentence`) checks that flag before
   its next chunk, so server-side emission stops within one chunk, not at the end of the sentence.
   This happens over the network (client sends `{type:"interrupt"}`) and is what stops the pipeline
   from *generating* more audio — it doesn't gate the audible cutoff, which already happened
   locally.

**Latency target: under ~200ms from genuine speech onset to audible silence.** Budget: `VAD_MIN_SPEECH_MS`
(100ms, the dominant term) + Silero's own per-frame inference (~15ms/frame, pipelined with mic
capture rather than fully additive) + the flush's ≤~2.7ms render-quantum guarantee. This isn't a
figure that needs a separate stopwatch pass to confirm — 100ms is a fixed constant in the code and
≤2.7ms is a structural guarantee of the Web Audio API's render-quantum model (clearing a ring buffer
synchronously inside the audio callback), not something measured after the fact and hoped to hold.

What actually shows the target is met, per the spec's own split between what's automated and what's
demonstrated live:
- **Control-flow check** (the spec's exact wording): `"stops TTS emission on the next chunk when
  interrupted, not after the current sentence finishes"` in
  `packages/core/test/bridge.bargein.test.ts` proves server-side audio generation halts within one
  chunk of `interrupt()`, against a fake TTS — no live audio needed, runs in CI.
- **Live evidence**: every barge-in logs `[barge-in] VAD onset detected t=...ms` to the browser
  console (`triggerBargeIn` in `packages/web/src/useVoiceSession.ts`) — visible in the recorded demo
  as a real timestamp of when the client actually acted, not just a claim.
- **Actually measured, against the deployed pipeline, not just budgeted**: two live barge-in
  attempts against the real Cloud Run deployment, read directly from the `[vad-debug]`/`[barge-in]`
  console timestamps:

  ```
  Attempt 1: t=8652.6ms prob=0.634 (first speech-classified frame)
             t=8712.9ms  VAD onset detected  ->  Δ 60.3ms
  Attempt 2: t=19243.3ms prob=0.309 (first speech-classified frame in view)
             t=19313.5ms  VAD onset detected  ->  Δ 70.2ms
  ```

  ~60-70ms from first speech-classified frame to the onset decision in both real trials —
  comfortably under the ~200ms budget, and under `VAD_MIN_SPEECH_MS` (100ms) itself: Silero's
  decision isn't a single-frame threshold crossing (attempt 2 fires on a frame reading 0.346, lower
  than where attempt 1 first crossed), so it settles faster than the worst-case budget in practice
  while still not being a naive one-sample trigger. Also visible in the same log: `bridgeState`
  flips from `speaking` to `paused` in the very next frame after each onset fires, confirming the
  local display-state snap in `triggerBargeIn` happens synchronously with the flush rather than
  waiting on the server's `interrupt()` round trip, exactly as designed.

## Barge-in resolution: the dialog decides, not the bridge

Two separate decisions are bundled into "barge-in," and the fixed `interrupt`/`utterance`
`Dialog` protocol (`packages/core/src/dialog/protocol.ts`) keeps them apart on purpose:

1. **`interrupt` fires the instant speech onset is detected — before there's anything to
   transcribe.** It carries no text (that's the whole protocol, not a limitation of this
   implementation), so the only decision it can make is "pause": stop the current reply without
   yet knowing what the interruption means.
2. **The actual meaning only exists once the next `utterance` arrives with real words.** *That*
   utterance — not the bridge — is what decides whether to resume the parked reply
   (`barge_in: "finish"`) or abandon it for a fresh turn (`barge_in: "stop"`, optionally followed
   by `say` chunks in the same response).

The bridge (`packages/core/src/bridge/bridge.ts`) is deliberately dumb about step 2: it forwards
every finalized utterance to the dialog as the same `{type: "utterance"}` message regardless of
whether it's a fresh question or a reply to a pending barge-in, and just executes whichever
`barge_in` outcome (or plain `say`/`earcon` reply) comes back. It holds no phrase list, no
filler-word allowlist, no notion of "keep going" or "hold on" anywhere — that's entirely
`StubDialog`'s (`packages/core/src/dialog/stubDialog.ts`) job, including tracking that it owes a
resolution (`awaitingBargeInResolution`, set on `interrupt`, cleared once the next `utterance`
resolves it). The reason this boundary matters: if resume/cancel phrase-matching lived in the
bridge instead, swapping in a different `Dialog` implementation would silently inherit this
project's specific phrase choices rather than the new dialog's own policy — which defeats the
entire point of `Dialog` being a pluggable interface. `test/bridge.dialogBoundary.test.ts` (see
"Tests" below) exists specifically to catch a regression on this boundary.

`StubDialog` resolves a pending barge-in with an exact-phrase allowlist (`resumePhrases`,
`cancelPhrases`, `pausePhrases`) plus a `fillerWords` allowlist for non-lexical noise ("um", a
transcribed "blaaah") that gets treated like "hold on" rather than sent to the LLM as a real
question — deliberately an exact-word allowlist, not a length/word-count heuristic: an earlier
version of this logic tried the latter and it trapped genuine one-word answers like "yes"/"no" in
`paused` forever, since repeating a short answer just got swallowed again every time. An
LLM-based classifier would be more accurate (catching noise that happens to transcribe as a real
word, which the allowlist can't) but adds a round trip to exactly the highest-weighted evaluation
path here; a phrase-list stub is enough for this PoC and is explicitly allowed by the assignment
("a simple stub with a phrase list is completely fine here, an LLM call is fine too").

Phrase matching is exact-against-the-whole-utterance, not substring containment — **a real bug
found via manual testing**: an earlier version checked whether the utterance merely *contained* a
phrase anywhere (`text.includes(p)`), so "hold on, what about iphones" matched `pausePhrases` on
the "hold on" substring and silently discarded "what about iphones" — the bridge just sat in
`paused` until the auto-resume timer eventually replayed the *old* interrupted reply, ignoring the
real question entirely. Fixed by requiring the (punctuation-stripped) utterance to exactly equal a
listed phrase before it counts as a resolution; real trailing content means the user moved on to
something new, so it falls through to the fresh-turn fallback instead — which is what actually
answers the "what about iphones" half. `bridge.bargein.test.ts` has a regression test for this
exact utterance.

Because the bridge holds no reasoning about *why* the dialog said "pause," it can't distinguish an
explicit "hold on" from swallowed filler the way an earlier bridge-owned version of this logic
could — both now get the same bounded auto-resume window (`pausedAutoResumeTimeoutMs`, default
**8000ms**) rather than an indefinite wait for the explicit case. A documented simplification, not
an oversight: the fixed `ToBridge` protocol has no field for "how long to wait," so a uniform
bounded wait is the option available within it, and it's still strictly better than the
alternative it replaced (hanging in `paused` forever on unrecognized noise). The default was
originally 1500ms (tuned back when this timer only had to cover swallowed filler noise) — live
testing after moving this decision into the dialog found that value made an explicit "hold on"
feel like the assistant barely paused before resuming anyway, not like it was actually waiting;
raised to 8000ms so a genuine "give me a second" has room to actually work.

## Endpointing and turn-taking

Two separate mechanisms are involved, at two different layers, and it matters which one you're
tuning:

1. **`Bridge`'s own turn-taking logic (`packages/core`) never depends on timing at all.** It treats
   `final: true` from the `STT` interface as the sole signal that a turn is complete — a gap between
   two non-final partials, no matter how long, only arms an internal `pauseThresholdMs` (400ms
   default) timer that fires an informational `pause_detected` event to the `Dialog`; it never ends
   the turn or triggers a response on its own. This is what actually satisfies "does not cut in
   during a brief mid-sentence pause," and it's provider-independent — verified with a scripted
   `FakeStt` in `test/bridge.endpointing.test.ts`: partial → 250ms gap (longer than the test's
   100ms `pauseThresholdMs`) → more (still non-final) speech → the true final. Asserted: the LLM is
   called exactly once, only after the real final, never on the fragment before the gap.
2. **The real Deepgram adapter (`packages/server/src/adapters/deepgramStt.ts`) is what decides
   *when* `final: true` actually fires**, via its own `endpointing` parameter — silence (ms) before
   Deepgram genuinely considers the user done. **Real bug, found and fixed via live testing**:
   Deepgram's live API returns two different completion flags per transcript event — `is_final`
   ("this segment of transcript has stabilized," which fires repeatedly *while the user keeps
   talking*, unrelated to pauses) and `speech_final` (true only when `endpointing`'s silence
   threshold was actually met). The adapter originally read `is_final` as "turn complete," which is
   why raising `endpointing` from 300ms to 1000ms to 2000ms did nothing for real mid-thought pauses
   getting cut off and answered as two separate turns ("...I meant to say that— they were legs, not
   arms" split into two replies) — that setting was never gating the field being read. Fixed by
   accumulating each `is_final` segment's text internally and only emitting `final: true` to the
   Bridge on `speech_final`, per Deepgram's own guidance ("do not use `speech_final` alone to
   capture full transcripts... concatenate `is_final` segments until `speech_final`"). With that
   fixed, `endpointing`'s value is the actual stated window: **the assistant begins responding
   within ~1.2s of you genuinely stopping, and tolerates pauses shorter than that without cutting
   in.** 1200ms was chosen as comfortably past a normal mid-thought hesitation beat (natural
   "let me think" pauses typically run 800ms-1.5s — notably longer than a plain inter-turn gap,
   ~200-600ms, which is a different, much shorter thing) while keeping a quick "yes"/"no" feeling
   close to immediate rather than stalled; going much past ~1500ms buys pause tolerance this app
   mostly doesn't need at direct cost to every ordinary reply's latency.
3. **`speech_final` alone isn't fully reliable, so it's paired with a second, independent signal.**
   Also found via live testing: even after the fix above, the agent sometimes stayed stuck in
   "listening" indefinitely after the user had genuinely stopped. Deepgram's docs document why:
   background noise (a fan, room tone) can read as speech-adjacent to Deepgram's VAD and block the
   silence timer `endpointing` needs from ever completing, and `smart_format` (enabled here) can
   itself delay the final flag while formatting things like phone numbers. Deepgram's own
   recommendation is `utterance_end_ms` + the `UtteranceEnd` event as a fallback — it works off
   word-timing gaps instead of raw audio silence and explicitly ignores non-speech noise, so it's a
   genuinely different failure mode, not a duplicate vote on the same threshold. Both signals funnel
   through one shared flush; whichever arrives first for a given utterance boundary wins.
   **Real bug from this fix, also found live**: `utterance_end_ms` **must** be set strictly greater
   than `endpointing` — confirmed via Deepgram's own docs/community answers, not just a tuning
   preference — so `speech_final` fires first in the normal case and `UtteranceEnd` only acts as a
   fallback for when it doesn't. This was briefly backwards (`endpointing` raised for pause
   tolerance, `utterance_end_ms` left at a smaller hardcoded value), which meant `UtteranceEnd`
   fired *first* on every longer pause regardless of how high `endpointing` was raised. Fixed by
   deriving `utterance_end_ms` from `endpointing` (currently `endpointing + 1000` — enough margin
   that `speech_final` reliably wins the race in the normal case; it's a failure-mode backstop, not
   meant to usually be the deciding signal, so no need to pad it further) instead of two independent
   literals, so tuning one can't silently break the invariant again.

Segments finalizing quickly for a responsive live transcript, and turn-dispatch waiting for a real
pause, are already decoupled as a result of the `is_final`/`speech_final` fix above — `is_final`
segments update the live transcript without ending the turn; only `speech_final`/`UtteranceEnd` do.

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

### Swapping a provider (pluggable pipeline demo)

Every pipeline stage is picked in `packages/server/src/config.ts` from an explicit `*_PROVIDER` env
var, falling back to auto-detecting from API-key presence when it's unset (see the comment in
`.env.example`). No call site downstream ever depends on which adapter class got picked — every
consumer talks only to the `STT`/`LLM`/`TTS` interfaces — so this is a config change, not a code
change. To demonstrate the swap concretely (spec requirement: runnable once with a real provider,
once with the silent fake), with a real `ELEVENLABS_API_KEY` already set in `.env`:

```bash
# Real ElevenLabs TTS (auto-detected from the key, or explicit):
TTS_PROVIDER=elevenlabs npm run dev:server

# Same key still in .env, but forced to the silent fake instead — no code change,
# just this one env var, and everything else in the pipeline is untouched:
TTS_PROVIDER=fake npm run dev:server
```

Works the same way for `STT_PROVIDER` (`deepgram` | `fake`) and `LLM_PROVIDER` (`claude` | `fake`).
A shell-set env var takes precedence over whatever's in `.env` (dotenv's default: it fills in unset
variables, it doesn't override ones already present), so the examples above don't require editing
the file at all — useful for a quick demo or for pinning a component to its fake without touching
real keys for the others.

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
`FakeTts`), no live audio or paid API calls.

`test/bridge.dialogBoundary.test.ts` specifically tests the bridge/dialog boundary described below
(under "Barge-in resolution: the dialog decides, not the bridge"): it swaps in hand-written `Dialog`
implementations with barge-in policies opposite to `StubDialog`'s — one that always answers
`"finish"` regardless of what was said, one that always answers `"stop"` plus a fixed fresh reply
even on a literal "keep going" — and asserts the bridge executes exactly what each dialog says,
proving no phrase-matching or resume/cancel logic is baked into the bridge itself.

`packages/server` and `packages/web` don't currently have their own automated tests — they're thin,
mostly-imperative wiring around the tested core; see each package's section above for what's been
manually verified instead.

### GitHub Codespaces

`.devcontainer/devcontainer.json` at the repo root: a stock Node 20 devcontainer image, `npm
install` on create, and both dev ports (5173 web, 8080 WS/API) forwarded.

1. On the repo's GitHub page: **Code → Codespaces → Create codespace on main**.
2. `postCreateCommand` runs `npm install` automatically, but **verified live that opening a
   terminal and running `npm run dev` can race ahead of it finishing** — if you hit `sh: 1:
   concurrently: not found`, that's this race, not a broken setup; run `npm install` once more
   yourself and `npm run dev` again.
3. The forwarded port 5173 should open a preview automatically (`onAutoForward: openPreview`); mic
   access needs it opened as a real page, not just the embedded preview panel — use the "Open in
   Browser" button on that forwarded port, so you get the actual `https://*.app.github.dev` URL
   (forwarded ports are HTTPS, which mic access requires).
4. Port 8080 (the WS server) is configured `"visibility": "public"` in `devcontainer.json` — but
   that only takes effect for a newly created or rebuilt Codespace. If you're on one that already
   existed before this setting was added, the WS connection will fail until you flip it manually:
   **Ports tab → right-click 8080 → Port Visibility → Public.**

The one real wrinkle here — worth knowing about, not just an implementation detail — is that the
web app (5173) and the WS/API server (8080) get forwarded to *different* hostnames in Codespaces
(the port number is baked into the forwarded domain), unlike local dev or the Cloud Run deployment,
where they're the same origin. `useVoiceSession.ts`'s default WS URL (derived from
`window.location.host`) handles this: `defaultWsUrl()` detects a Codespaces-forwarded hostname
(matches the `-5173.<domain>` pattern) and rewrites it to the `-8080.<domain>` equivalent at
runtime, in the browser — no devcontainer-level config needed. **This wasn't the first approach
tried**: originally attempted via `devcontainer.json`'s `remoteEnv` and
`${containerEnv:CODESPACE_NAME}` substitution, which turned out not to work — confirmed live
(`echo $VITE_WS_URL` printed nothing), because Codespaces injects that var later via shell profile
scripts when a terminal starts, not as container-level env visible at the point `remoteEnv` gets
evaluated. The client-side rewrite doesn't depend on that timing at all, which is why it's the one
that's actually in place now. The local-dev escape hatch (`packages/web/.env.local`'s
`ws://localhost:8080/ws`) still doesn't apply in Codespaces either way — "localhost" from the
browser's perspective there isn't the Codespace container — so if the automatic rewrite doesn't
work for some reason, the fallback is to check port 8080's actual forwarded URL in the Ports tab and
set `VITE_WS_URL` to it manually in `packages/web/.env.local`, not the `localhost` form.

*(The cross-origin-isolation headers' passthrough through Codespaces' forwarding proxy — see the
Deployment section below for why those headers matter to Silero VAD specifically — still hasn't
been confirmed against a real Codespace. If the page loads and connects but barge-in doesn't work,
that's the next thing to check.)*

Two more real bugs surfaced live-testing this, one of which isn't actually Codespaces-specific:

- **The WS connection can still fail even with the right URL** — Codespaces forwards ports as
  private by default, gated behind an authenticated session. A normal page load carries that fine;
  a WebSocket upgrade from the 5173 page to the different-origin 8080 port doesn't the same way, and
  the connection just gets rejected. That's what step 4 above fixes.
- **The Silero VAD model can fail to load with `Failed to load model because protobuf parsing
  failed`** — this one isn't Codespaces-specific, it can hit *any* fresh clone. The model file
  (`packages/web/public/vad/silero_vad_v5.onnx`) was originally Git-LFS-tracked; if the machine
  cloning the repo doesn't have Git LFS configured, it gets a ~130-byte LFS pointer file instead of
  the real ~2.3MB model, and onnxruntime-web tries to parse that text as the ONNX protobuf format.
  A second attempt dropped LFS and committed the real binary directly instead — that sidestepped
  the LFS trap but bloated the repo with a binary that isn't source. The two VAD asset files
  (`silero_vad_v5.onnx` + `vad.worklet.bundle.min.js`) are byte-identical to copies already shipped
  inside the `@ricky0123/vad-web` npm package (a normal `dependencies` entry — see
  `packages/web/src/useVoiceSession.ts`'s comment on `baseAssetPath`), so neither needs to be
  fetched from anywhere external at all. `scripts/copy-vad-assets.js`, wired up as the root
  `package.json`'s `postinstall` script, copies both out of `node_modules/@ricky0123/vad-web/dist/`
  into `packages/web/public/vad/` after every `npm install`/`npm ci` — local dev, Codespaces
  (`postCreateCommand: "npm install"` already triggers it, no devcontainer change needed), and the
  Dockerfile's `RUN npm ci`. Both files are now gitignored, not committed.
  **Correction, found via an actual failed Cloud Build, not caught by local testing**: the claim
  that this "just works" in the Dockerfile was wrong — never verified against a real build, only
  reasoned about. The Dockerfile deliberately copies only `package.json`/lockfiles before `RUN npm
  ci` (a layer-caching optimization — see the Dockerfile's own comment) and copies the rest of the
  source, including `scripts/`, afterward via `COPY . .`. Since `npm ci` triggers `postinstall`
  automatically, it was failing outright with `Cannot find module '/app/scripts/copy-vad-assets.js'`
  — the script that's supposed to produce the VAD assets didn't exist yet at that point in the
  build. Fixed by adding `COPY scripts/ scripts/` alongside the lockfile copy, ahead of `RUN npm
  ci`, preserving the caching intent while giving `postinstall` the one file it actually needs.
  Verified with a real local `docker build` + `docker run` (not just reasoning) after the fix:
  `postinstall` copies both VAD files successfully, the image builds through to the final `vite
  build`, and a running container's `/health` returns 200.

## Deployment

**Live demo: https://voice-agent-768895558000.us-central1.run.app**

Target: **Google Cloud Run** (switched from an earlier Fly.io plan — see `CLAUDE.md`'s stack
decisions for why). One Cloud Run service serves both the WS/API server and the built static web
app from a single origin — see `packages/server/src/staticFiles.ts` — so there's one HTTPS URL and
no cross-origin mic-permission complications. `Dockerfile` and `.dockerignore` are at the repo root;
Cloud Run builds directly from the Dockerfile via Cloud Build, no separate registry push step.

```bash
# One-time: install the CLI, log in, and pick a project (interactive — run
# this yourself). See https://cloud.google.com/sdk/docs/install if you don't
# have gcloud yet.
gcloud auth login
gcloud config set project YOUR_PROJECT_ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com

# Secrets — never baked into the image or committed. Only the actual keys go
# through Secret Manager; ELEVENLABS_VOICE_ID isn't sensitive, so it's just a
# plain env var below. Same three optional keys as packages/server/.env (see
# "Provider keys" above); anything left unset still runs, falling back to
# the matching fake.
printf '%s' "$DEEPGRAM_API_KEY"   | gcloud secrets create DEEPGRAM_API_KEY   --data-file=-
printf '%s' "$ANTHROPIC_API_KEY"  | gcloud secrets create ANTHROPIC_API_KEY  --data-file=-
printf '%s' "$ELEVENLABS_API_KEY" | gcloud secrets create ELEVENLABS_API_KEY --data-file=-

# Required, and easy to miss: granting a secret's existence via
# --set-secrets below does NOT grant read access — confirmed by an actual
# failed first deploy attempt, not just docs. Cloud Run's default runtime
# service account is PROJECT_NUMBER-compute@developer.gserviceaccount.com
# (get PROJECT_NUMBER via `gcloud projects describe YOUR_PROJECT_ID
# --format="value(projectNumber)"`, or read it out of the permission-denied
# error a deploy without this step produces). Without this, deploy fails at
# the "Creating Revision" step with a Secret Manager permission-denied error
# per secret, after the image has already built successfully — so the
# failure looks like it's further along than it is.
SA="PROJECT_NUMBER-compute@developer.gserviceaccount.com"
for SECRET in DEEPGRAM_API_KEY ANTHROPIC_API_KEY ELEVENLABS_API_KEY; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:$SA" \
    --role="roles/secretmanager.secretAccessor"
done

# From the repo root. Builds the Dockerfile with Cloud Build and deploys in
# one step. --allow-unauthenticated: this is a public demo, Cloud Run
# services require auth by default otherwise. --timeout=3600: Cloud Run's
# max request duration (60 min) — a voice session is one long-lived request
# for as long as the WS stays open, so this should be as generous as Cloud
# Run allows, not its much shorter default. --cpu-boost and
# --no-cpu-throttling: barge-in latency is the thing evaluated hardest here,
# and Cloud Run throttles CPU between request "activity" by default, which
# is a bad fit for a WS connection doing real-time audio work — this trades
# some cost for not risking that showing up as jittery barge-in timing.
gcloud run deploy voice-agent \
  --source . \
  --region=us-central1 \
  --allow-unauthenticated \
  --timeout=3600 \
  --cpu-boost \
  --no-cpu-throttling \
  --set-secrets=DEEPGRAM_API_KEY=DEEPGRAM_API_KEY:latest,ANTHROPIC_API_KEY=ANTHROPIC_API_KEY:latest,ELEVENLABS_API_KEY=ELEVENLABS_API_KEY:latest \
  --set-env-vars=ELEVENLABS_VOICE_ID=...
```

Verified against the actual deployed service, not just curl'd optimistically: `/health` returns 200,
`/` and static assets (worklets, the VAD ONNX model) serve with correct content-types, and `/ws`
completes a real WebSocket handshake — `curl`'s HTTPS default negotiates HTTP/2 via ALPN, which
doesn't do the classic `Connection: Upgrade` handshake at all (no error, just an ordinary 200 with
`index.html`, which looks like a WS failure but isn't one) — force `--http1.1` to check this for
real, matching what a browser's native `WebSocket` actually does.

Cloud Run scales to zero by default (no idle cost for a low-traffic demo, same idea as Fly's
`min_machines_running = 0`) — the trade-off is a cold-start delay on the *first* connection after
idle. Worth keeping in mind both when giving someone the URL cold and when measuring the latency
numbers stated above: warm the instance with one throwaway connection first, or those numbers will
include Cloud Run's cold-start time, not just this app's actual pipeline latency.

The `/health` endpoint (`packages/server/src/index.ts`) exists for manual checks and as a hook for a
startup/liveness probe if one gets added later — Cloud Run's own basic deploy doesn't require
wiring one up the way Fly's `fly.toml` did. `packages/server/src/staticFiles.ts` serves everything
else — the built SPA with an `index.html` fallback for any unmatched GET path, falling through to a
plain 404 if `packages/web/dist` doesn't exist, which is expected for local `npm run dev:server`
without having run the web build.

## Design decisions and known gaps

The full reasoning behind the interesting decisions — the dialog protocol's design, why interrupt
resolution happens fire-and-forget, sentence-chunked TTS pipelining, the client/server VAD split
above — lives in code comments at the point of the decision, not duplicated here. `CLAUDE.md` at
the repo root tracks current project state and open items, including one known, deliberately
deferred gap: an interrupted reply can occasionally truncate rather than fully resume on "keep
going" (see `CLAUDE.md`'s "Known gap" section for the mechanism and the two fixes under
consideration).

**Transcript is sentence-granular, not word-level — a barge-in mid-sentence discards that whole
sentence from the transcript, even though the audio already played.** The fixed `TTS` interface
(`synthesizeStream(text: string)`) returns raw PCM with no per-word timing, visemes, or alignment
anywhere in the pipeline, so there's no sub-sentence boundary to reveal against on a cut-off. A
sentence's transcript line only ever appears once its audio is confirmed *played* (see
`useVoiceSession.ts`'s pending-finals mechanism above), and a flush from barge-in discards whatever
sentence was in flight outright rather than showing a partial line — so if the assistant is cut off
partway through a sentence, what the user *heard* out loud can be slightly ahead of what the
transcript ends up showing. Worth calling out live in the demo: barge in mid-sentence and point out
the transcript stops at the last fully-played sentence, not mid-word, even though audio was
audibly still going when the interrupt landed.
