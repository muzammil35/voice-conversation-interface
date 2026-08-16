# Voice Agent — take-home assessment

Browser-based, hands-free voice assistant loop (STT -> LLM -> TTS, streamed both ways) with
barge-in as the centerpiece. This is a 5-6 day take-home; see `docs/assignment-spec.md` for the
full assignment text verbatim — it isn't duplicated here.

Deadline mindset: this is a PoC, not production. Judgment calls are expected and are explicitly
part of what's being evaluated — prefer a documented, defensible simplification over scope creep.

## Stack decisions (already made, don't re-litigate without reason)

- Backend: Node.js + TypeScript
- Transport: WebSocket, raw PCM audio frames (not WebRTC — simpler to control precisely for
  barge-in cutoff timing)
- STT: Deepgram (streaming, built-in endpointing signals)
- LLM: Claude Haiku 4.5 via Anthropic API (fast first-token latency)
- TTS: ElevenLabs (streaming synthesis, clean mid-stream cutoff)
- Deploy target: Fly.io (handles long-lived WebSocket connections; free HTTPS)

No provider API keys are configured yet (user has none as of this session). Real adapters are
code-complete but untested against live providers — every adapter falls back to a fake
automatically when its key is missing (see `packages/server/src/config.ts`), so the system always
runs end-to-end even with zero keys configured.

## Repo layout

```
voice-agent/
  packages/
    core/     <- DONE. The reusable loop: interfaces, dialog protocol, Bridge state machine,
                 StubDialog, fakes, control-flow tests.
    server/   <- DONE (untested against live providers — no keys yet). WS host, real STT/LLM/TTS
                 adapters, wires a real Bridge per connection.
    web/      <- DONE (verified against fakes in a real browser). React client: mic capture,
                 client-side VAD, playback, transcript UI, synthesized earcons.
```

All three packages exist and typecheck (`npm run typecheck` from repo root). Core's test suite
passes (`npm test`). End-to-end verified locally through a real Chrome tab against the server's
fake fallback pipeline: mic → WS → Bridge → transcript/state/earcons → TTS playback → back to
listening, no console errors. Not yet verified: real providers (no keys), barge-in through an
actual browser mic (fake STT in the no-keys fallback only emits one scripted turn per session, so
manual barge-in testing needs either real keys or a longer scripted fake), mobile browsers,
deployment.

## packages/core — what's built and how it fits together

- `src/types.ts` — `AudioChunk` (Uint8Array/PCM16), `AudioStream`, `Message` (user/assistant only,
  no "system" role — a real LLM adapter takes system prompt as its own constructor param, matching
  how Anthropic's API actually works).
- `src/interfaces/{stt,llm,tts}.ts` — the three fixed pluggable interfaces from the spec, verbatim.
- `src/dialog/protocol.ts` — the fixed `FromBridge`/`ToBridge` message types, verbatim.
- `src/dialog/dialog.ts` — `Dialog` interface: `handle(msg: FromBridge): AsyncIterable<ToBridge>`.
  Not specified by the spec (only the message shapes were); this is our own design choice, made to
  mirror the STT/LLM/TTS interfaces (pull-based async iterables) for consistency.
- `src/dialog/stubDialog.ts` — minimal dialog. Forwards utterances to the LLM, streams the reply
  back as `say` chunks, emits `accepted` earcon on receiving an utterance and `ready` right as the
  first LLM chunk arrives (not after the full reply — earcon should land as speech is about to
  start, not after silent generation completes). On `interrupt`, always answers
  `barge_in: "pause"` — it has no transcript yet at interrupt time, so it can't make a smarter call;
  the bridge resolves the real resume/cancel/fresh-turn decision once the next utterance's text
  exists (see `Bridge.resolvePause`).
- `src/bridge/bridge.ts` — **the core state machine.** States:
  `idle -> listening -> thinking -> speaking -> (paused | listening)`.
  - `start(audio)`: sets state to `listening`, fires the `listening` earcon once (session start,
    not on every return to listening), then runs `runSttLoop` for the life of the session.
    `start()` doesn't resolve until the STT stream itself ends — callers that need to act mid-session
    (e.g. call `interrupt()` at a specific moment) must call `void bridge.start(audio)`, not await it.
  - `runSttLoop`: pulls STT events, records transcript deltas for every event (partial or final),
    and only treats `final: true` as turn-triggering. Non-final events arm a pause-detection timer
    (endpointing) that fires `pause_detected` to the dialog if silence exceeds `pauseThresholdMs`.
  - `handleUserUtterance` is called *without* awaiting `processNewTurn`/`resolvePause` — this is
    load-bearing, not a shortcut: it's what lets the STT loop keep consuming mic audio while a reply
    is being generated/spoken, which is a prerequisite for barge-in to be possible at all.
  - A final utterance arriving while state is `thinking`/`speaking` (i.e. no `interrupt()` has fired
    yet) is deliberately ignored as a turn-trigger — real barge-in is defined as coming from
    `interrupt()` (representing client-side VAD), not from STT finalizing mid-reply, since STT alone
    (no echo cancellation modeled) can't distinguish genuine user speech from captured assistant
    audio.
  - `interrupt()`: synchronous, no `await`. Sets `turn.aborted = true` immediately — this is the
    actual barge-in latency guarantee. Every loop that touches the turn (`pullDialog`,
    `consumeQueue`, `speakSentence`) checks `turn.aborted` right before doing more work, so cutoff
    happens on the next chunk, not after the current sentence. Hands off to `resolveInterrupt`
    (fire-and-forget) to decide what the interruption means.
  - `resolveInterrupt`: asks the dialog for a `stop`/`pause`/`finish` decision. `stop` discards
    everything. `pause`/`finish` capture `turn.remainder()` (the cut-off sentence + anything still
    queued) into `pendingResume` and go to `paused`. Critically, it first `await`s
    `turn.consumeQueuePromise` before touching state or `remainder()` — found as a real bug via
    manual testing with live providers (not caught by fakes, which are effectively instant): the
    dialog round trip here is fast (StubDialog answers synchronously), but `consumeQueue`'s loop is
    not — `speakSentence` can be blocked on an already-in-flight TTS chunk read and will emit at
    least one more `onAudioChunk` before it notices `turn.aborted`. Without waiting,
    `resolveInterrupt` would send `"paused"`/`"listening"` to the client *before* that trailing
    chunk arrives, so the client (which uses that state message as its cue that no more stale audio
    is coming) plays it right after — audibly, the assistant keeps talking for a beat after the UI
    already shows "listening". `consumeQueue` now records `turn.collectedRemainder` itself as it
    notices the abort (cut-off sentence + anything still queued), rather than `remainder()` racily
    reading `currentSentence`/queue state after the fact — that field is gone, replaced by
    `Turn.collectedRemainder`.
  - `resolvePause`: when the next utterance arrives while `paused`, matches it against three
    bridge-owned phrase lists (not part of the wire protocol — see "known gap" below for why this
    exists), per spec's "'Keep going' resumes... 'Hold on' pauses... The user can abandon a reply
    entirely": `pausePhrases` ("hold on", "wait", ...) is checked first and is a silent no-op —
    stays `paused`, doesn't touch `pendingResume`, never reaches the dialog/LLM. `resumePhrases`
    replays `pendingResume` without re-calling the LLM. `cancelPhrases` discards it and returns to
    `listening`. Anything else falls through to a fresh turn via `processNewTurn`.
  - `interruptedWithNothingToResume`: a real bug found via manual testing with live providers (not
    caught by the fake-based tests, since fakes are effectively instant). Generation/transport
    routinely outruns real-time playback (see "Known gap" below), so the bridge can finish an
    entire reply and return to `listening` *before* a client interrupt — sent because the client is
    still audibly playing buffered audio — actually arrives. `interrupt()` then no-ops (nothing to
    abort) and sets this flag instead of just silently doing nothing; `resolveInterrupt` sets it too
    when `turn.remainder()` comes back empty. `handleUserUtterance`'s `listening` branch checks it:
    if the very next utterance matches a pause/cancel phrase, it's swallowed instead of falling
    through to `processNewTurn` — otherwise saying "stop" right as a reply finishes got answered
    conversationally ("I am stopping") instead of silently complying, since from the bridge's state
    machine there was no live turn left to formally cancel.
  - Sentence-chunked TTS pipelining: `pullDialog` and `consumeQueue` run concurrently
    (`Promise.all`) via a small `AsyncQueue`, so TTS for sentence 1 can be playing while the LLM is
    still generating sentence 2+. This is how "TTS streams as the LLM streams" is satisfied given
    the fixed `TTS.synthesizeStream(text: string)` signature only takes one string at a time.
  - Errors anywhere in the pipeline funnel through `handleError`: emits `failed` earcon, resets to
    `listening`. Never hangs.
- `src/fakes/{fakeStt,fakeLlm,fakeTts}.ts` — scripted, support delays and mid-stream error
  injection. Used by all tests; will also be the "swap demonstration" (real TTS vs. fake TTS) later.
- `test/*.test.ts` — 11 tests, all passing, all against fakes only. Covers: both-way streaming,
  immediate barge-in cutoff, "paused" not reported until the audio loop actually stops emitting
  (regression test for the `consumeQueuePromise` race above), resume, "hold on" staying paused
  without touching the LLM, a stale interrupt (turn already finished) swallowing "stop" instead of
  answering it, fresh-turn, endpointing through a mid-utterance pause, sustained silence,
  simultaneous-start race, provider-hiccup -> failed earcon.

Run tests: `npm test` (from repo root or `packages/core`). Typecheck: `npm run typecheck` (from
`packages/core`).

## packages/server — WS host + real adapters

- `src/wireProtocol.ts` — the client↔server WS contract, separate from and layered on top of the
  fixed dialog protocol: binary frames are raw PCM16 audio (mic up, TTS down, no envelope — audio
  is the hot path), JSON text frames carry everything else (`state`, `transcript`, `earcon`,
  `error` down; `interrupt` up). `ws` tags frames with `isBinary` so the two never need disambiguating
  by content.
- `src/wsBridgeOutput.ts` — implements core's `BridgeOutput` by forwarding each callback to one
  WS connection as the wire protocol above.
- `src/audioStreamFromWs.ts` — the inverse: adapts incoming binary WS frames into the `AudioStream`
  (`AsyncIterable<AudioChunk>`) the core `STT` interface expects.
- `src/config.ts` — `createPipeline()` picks a real adapter when its API key env var is set,
  otherwise falls back to the matching core fake and logs a warning. This is *the* mechanism behind
  the "pluggable swap" success criterion — every call site only ever depends on the `STT`/`LLM`/`TTS`
  interfaces from `@voice-agent/core`, so swapping is a config change, not a code change.
- `src/adapters/{deepgramStt,claudeLlm,elevenLabsTts}.ts` — real provider adapters. Written and
  typechecked, **not yet run against live providers** (no keys yet):
  - `deepgramStt.ts`: bridges Deepgram's event-emitter `listen.live()` client into the pull-based
    `AsyncIterable` the `STT` interface expects via a small manual queue (same pattern as
    `audioStreamFromWs.ts`). `nova-2`, `interim_results: true`, `endpointing: 300`.
  - `claudeLlm.ts`: `claude-haiku-4-5-20251001` via `messages.stream()`. System prompt is a
    constructor param (see the `Message` type note in `packages/core`), not part of the message
    array.
  - `elevenLabsTts.ts`: REST streaming endpoint with `output_format=pcm_16000` — ElevenLabs sends
    raw PCM16 directly, so no decode/resample step exists anywhere in the pipeline. Uses
    `eleven_flash_v2_5` for lowest first-byte latency.
- `src/index.ts` — the WS host itself: one `Bridge` + `StubDialog` + real-or-fake pipeline per
  connection. `bridge.start()` is fire-and-forgot (`void`) so the `message` listener stays live to
  route `{type:"interrupt"}` frames to `bridge.interrupt()` while a reply is in flight.
- `src/constants.ts` — `SAMPLE_RATE = 16000`, shared (by duplication, not import — see web's
  `audio/constants.ts`) across every hop of the pipeline so nothing needs to resample except the
  browser's mic capture worklet.
- `.env.example` — all three keys optional; anything unset falls back to a fake.

## packages/web — React client

- Mic capture: `public/worklets/mic-processor.js`, a standalone `AudioWorkletProcessor` (loaded via
  `addModule`, not bundled — worklets run in a separate global scope) that downsamples the
  browser's native-rate mic input to 16kHz PCM16 via linear interpolation and posts ~20ms chunks to
  the main thread as transferable `ArrayBuffer`s.
- Playback: `public/worklets/playback-processor.js` — a ring-buffer player. The main thread posts
  decoded Float32 chunks (`{type:"push"}`); a `{type:"flush"}` message clears the queue
  synchronously, so the very next render quantum (≤~2.7ms) goes silent. **This is what actually
  delivers the barge-in "no audio tail" guarantee** — everything upstream only needs to stop
  *sending* audio, not stop it in time.
- `src/useVoiceSession.ts` — the one hook that owns the whole audio graph, WS connection, and
  client-side VAD (a coarse RMS-energy gate over ~150ms of sustained loud mic input, gated to only
  fire while local state is `speaking`/`thinking`). On VAD onset it does two things, in this order
  and for a specific reason: (1) flush the playback worklet **locally, immediately** — this is the
  latency-critical path and doesn't wait on the network; (2) send `{type:"interrupt"}` to the server
  so the bridge's actual state machine (pause/resume/stop decision) catches up asynchronously. The
  round trip would be too slow to gate audible playback on.
  - **Fixed bug, found via manual testing with live providers**: `interruptFiredRef` (dedupes
    repeat VAD onsets into one `interrupt()` send) was only ever cleared inside the WS `"state"`
    handler, gated on `msg.state !== "speaking" && msg.state !== "thinking" && !isPlayingRef.current`.
    Generation/transport routinely outrun real-time playback (same root cause as the
    `interruptedWithNothingToResume` gap below), so the bridge frequently emits `"listening"`
    before the client finishes draining its playback buffer. A barge-in attempt that lands in that
    gap hits `Bridge.interrupt()` after the bridge has already moved on — the no-op branch that sets
    `interruptedWithNothingToResume` and returns *without* emitting a `"state"` message. The
    resulting utterance then starts a fresh turn via `processNewTurn`, whose first `"state"` messages
    are `"thinking"` then `"speaking"` — both explicitly excluded from the old reset condition — so
    `interruptFiredRef` stayed stuck `true` for the entire next reply, silently swallowing any real
    barge-in attempt during it. Fixed by also clearing it from the playback worklet's `"drained"`
    handler (the point where `isPlayingRef` actually goes false), keyed off the same
    `assistantIsActive()` check both places now share instead of each re-deriving it inline.
  - **Second, deeper bug in the same flag, also found via live testing** (console logging added
    temporarily to `onFrameProcessed` to inspect raw Silero probabilities during a failed attempt —
    since removed): the `"drained"`-handler fix above still wasn't enough. `triggerBargeIn` flushes
    the playback worklet's queue *before* the next `process()` call, so `"drained"` never fires for a
    flushed buffer at all — the very case that sets the flag is the one case its own reset path can't
    catch. That left only the `"state"` handler's reset, which requires a `"state"` message to arrive
    while `assistantIsActive()` is false — but `"thinking"`/`"speaking"` (the first messages of the
    very next turn) both count as active, so under back-to-back turns that keep racing ahead of
    playback (the common case here, not an edge case — see above), there may be no moment where a
    `"state"` message lands while nothing is genuinely active. Observed live: `interruptFiredRef`
    stuck `true` for ~2 turns in a row, silently swallowing every real barge-in attempt in that
    window despite Silero reporting 0.6-0.99 confidence the whole time. Root cause of the design, not
    just the implementation: the flag's job is deduping repeat `interrupt()` sends within *one
    continuous user utterance* — that's a lifecycle question about the user's speech segment, not the
    assistant's state, so tying its reset to assistant-side signals was solving the wrong problem.
    Fixed by resetting it in Silero's own `onSpeechEnd`/`onVADMisfire` callbacks instead (both were
    previously no-op/log-only) — the moment the user's segment genuinely ends, real barge-in or not.
    The two assistant-state-based resets are left in place as a harmless redundant safety net
    (Silero's own `speechRealStartFired` flag already prevents `onSpeechRealStart` from firing twice
    within one segment regardless of this flag's value, so an early reset from them can't cause a
    double `interrupt()` send).
- `src/transcript.ts` — pure reducer for incremental transcript deltas. User deltas are STT interim
  results (each one replaces the prior partial with the full utterance-so-far); assistant deltas
  are LLM fragments that concatenate while `final: false`, then get replaced by the complete
  sentence text on `final: true` (see `Bridge.speakSentence`) — which is why the transcript renders
  one line per TTS-synthesized sentence, not one line per whole reply.
- `src/audio/earcons.ts` — all four earcons (`listening`/`accepted`/`ready`/`failed`) are
  synthesized with Web Audio oscillators on the fly, not shipped as audio files (explicit choice —
  see chat history). Routed through their own `GainNode` straight to the destination, entirely
  separate from the playback worklet node, so they layer additively and can never clobber or be
  clobbered by in-flight speech.
- `src/ws/protocol.ts` — mirrors `packages/server/src/wireProtocol.ts` by duplication (the server
  package isn't browser-safe to import — pulls in `ws`/`node:http`). Only the two small
  `ClientMessage`/`ServerMessage` unions are duplicated; `BridgeState`/`EarconSound`/
  `TranscriptDelta` come from `@voice-agent/core` as `import type` (erased at build time).
- No reconnect logic, no multi-session support — one WS connection per page session, matches PoC
  scope.
- Verified in a real Chrome tab against the server's fake fallback (see repo-layout section above).
  Not yet verified: real providers, mobile browsers, barge-in via actual mic input (blocked on
  either real keys or a longer scripted fallback — the current no-keys `FakeStt` fallback in
  `config.ts` is single-turn).

## Known gap (identified, not yet fixed — deprioritized, see chat history)

**Resume can truncate the reply.** `pullDialog` aborts on interrupt exactly like `consumeQueue`
does, which means any part of the LLM's reply not yet *streamed back to the bridge* at the moment
of interrupt is never generated at all (the underlying request gets torn down). So `pause` +
"keep going" only recovers however much of the reply had already arrived by interrupt time — often
the whole thing in practice (LLM generation is usually much faster than TTS playback of the same
text, so generation frequently finishes before a human has listened long enough to interrupt), but
not guaranteed for long replies or very early interrupts.

Two fixes discussed, not yet decided/built:
1. Implement `finish` as a real distinct behavior: a background task that keeps draining the
   dialog/LLM (and optionally pre-synthesizes TTS) even while paused.
2. Simplify: never abort `pullDialog` on interrupt at all (only audio output stops); `stop` vs.
   `pause` just becomes "discard the buffered remainder" vs. "keep it." Leaning toward this one for
   a PoC — less code, removes a three-way branch that isn't pulling its weight.

User explicitly deprioritized this to get end-to-end working first (this session). Revisit once
the core loop is deployed and demoed — still leaning toward option 2 (simplify) if picked back up.

## Next steps (in rough order)

1. Get real provider keys into `packages/server/.env`, smoke-test each adapter individually
   (Deepgram, Claude, ElevenLabs), then the full real pipeline end to end.
2. Verify barge-in latency and correctness through an actual browser mic against real providers
   (the no-keys fake fallback can't exercise this — see packages/web section above).
3. Test in a mobile browser over HTTPS (mic permission flow specifically).
4. Decide + implement the resume-truncation fix (see "Known gap") — or explicitly decide to ship
   without it and document why.
5. Deploy to Fly.io, confirm HTTPS + mic permissions work there too.
6. Record the two-part demo (working system, then architectural walkthrough) per the assignment.
7. Root `README.md`: architecture, provider config/keys, measured latency vs. stated targets, how
   to run tests, Codespaces support. (A first pass may already exist by the time you read this —
   check before rewriting.)

## Working style notes for this project

- Judgment calls should be documented (in code comments and/or this file), not silently made —
  that's explicitly part of the evaluation.
- Prefer fixing/simplifying a design over aliasing behaviors as a permanent shortcut (see the
  `finish` gap above) — aliasing is fine as a *temporary* documented simplification under deadline
  pressure, not as a final answer.
- Tests are real control-flow tests against fakes, not smoke tests — keep them that way; add new
  ones when adding behavior, don't skip coverage to save time.
