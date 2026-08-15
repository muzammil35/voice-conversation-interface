# Voice Agent — take-home assessment

Browser-based, hands-free voice assistant loop (STT -> LLM -> TTS, streamed both ways) with
barge-in as the centerpiece. This is a 7-day take-home; see the full assignment text pasted
into the chat history if you need the original spec verbatim — it isn't duplicated here.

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

No provider API keys are configured yet. Real adapters have not been built.

## Repo layout

```
voice-agent/
  packages/
    core/     <- DONE (this session). The reusable loop: interfaces, dialog protocol,
                 Bridge state machine, StubDialog, fakes, control-flow tests.
    server/   <- NOT STARTED. WS host, real provider adapters, wires a real Bridge per connection.
    web/      <- NOT STARTED. React client: mic capture, client-side VAD, playback, transcript UI,
                 earcon audio assets.
```

Only `packages/core` exists right now. Everything else is future work.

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
    queued) into `pendingResume` and go to `paused`.
  - `resolvePause`: when the next utterance arrives while `paused`, matches it against a fixed
    resume-phrase / cancel-phrase list (bridge-owned, not part of the wire protocol — see "known
    gap" below for why this exists). Resume replays `pendingResume` without re-calling the LLM.
    Fresh-turn discards it and calls `processNewTurn` normally.
  - Sentence-chunked TTS pipelining: `pullDialog` and `consumeQueue` run concurrently
    (`Promise.all`) via a small `AsyncQueue`, so TTS for sentence 1 can be playing while the LLM is
    still generating sentence 2+. This is how "TTS streams as the LLM streams" is satisfied given
    the fixed `TTS.synthesizeStream(text: string)` signature only takes one string at a time.
  - Errors anywhere in the pipeline funnel through `handleError`: emits `failed` earcon, resets to
    `listening`. Never hangs.
- `src/fakes/{fakeStt,fakeLlm,fakeTts}.ts` — scripted, support delays and mid-stream error
  injection. Used by all tests; will also be the "swap demonstration" (real TTS vs. fake TTS) later.
- `test/*.test.ts` — 8 tests, all passing, all against fakes only. Covers: both-way streaming,
  immediate barge-in cutoff, resume, fresh-turn, endpointing through a mid-utterance pause,
  sustained silence, simultaneous-start race, provider-hiccup -> failed earcon.

Run tests: `npm test` (from repo root or `packages/core`). Typecheck: `npm run typecheck` (from
`packages/core`).

## Known gap (identified, not yet fixed — explicitly deferred, see chat history for full discussion)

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

Pick this up next session if not already resolved.

## Next steps (in rough order)

1. Decide + implement the resume-truncation fix above.
2. `packages/server`: real STT/LLM/TTS adapters (Deepgram/Claude/ElevenLabs) implementing the core
   interfaces, WS host wiring a real `Bridge` + real `BridgeOutput` per connection.
3. `packages/web`: React client — mic capture (AudioWorklet, PCM16 resample), client-side VAD
   calling `bridge.interrupt()` over the WS, streaming playback with hard-stop capability, running
   transcript UI, earcon audio assets (<500ms each: listening/accepted/ready/failed).
4. Deploy to Fly.io, confirm mobile browser mic permissions work over HTTPS.
5. Record the two-part demo (working system, then architectural walkthrough) per the assignment.
6. README: architecture, provider config/keys, latency targets and measurements, how to run tests,
   the design decisions already made (see git history / this file), Codespaces support.

## Working style notes for this project

- Judgment calls should be documented (in code comments and/or this file), not silently made —
  that's explicitly part of the evaluation.
- Prefer fixing/simplifying a design over aliasing behaviors as a permanent shortcut (see the
  `finish` gap above) — aliasing is fine as a *temporary* documented simplification under deadline
  pressure, not as a final answer.
- Tests are real control-flow tests against fakes, not smoke tests — keep them that way; add new
  ones when adding behavior, don't skip coverage to save time.
