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
- Deploy target: **Google Cloud Run** (switched from an earlier Fly.io plan — see below).
  **Deployed and verified**: https://voice-agent-768895558000.us-central1.run.app — `/health` 200,
  static assets serve with correct content-types, `/ws` completes a real WebSocket handshake
  (checked with `curl --http1.1`; plain `curl` defaults to HTTP/2 via ALPN and silently doesn't
  attempt the classic upgrade at all, which looks like a WS failure but isn't one — it just serves
  `index.html` with a 200, no error). Supports WebSocket upgrades over HTTP/1.1, listens on `$PORT`
  the same way the server already expects, scales to zero like Fly's `min_machines_running = 0`
  did. `Dockerfile`/`.dockerignore` at the repo root; `packages/server/src/staticFiles.ts` serves
  the built web SPA from the same origin/port as the WS endpoint (one service, one HTTPS URL, no
  cross-origin mic-permission complications). Real difference from Fly worth remembering: Cloud Run
  caps request/connection duration (currently up to 60 minutes, configurable) rather than being
  unbounded — plenty for a voice session, just not the same guarantee as an always-on VM.
  **Real gotcha, found via an actual failed first deploy, not anticipated in advance**:
  `--set-secrets` referencing a Secret Manager secret does not automatically grant the Cloud Run
  service's runtime account read access to it. The first deploy attempt built the image
  successfully, then failed at the "Creating Revision" step with a permission-denied error per
  secret — `roles/secretmanager.secretAccessor` has to be explicitly granted to
  `PROJECT_NUMBER-compute@developer.gserviceaccount.com` (Cloud Run's default runtime service
  account) on each secret first via `gcloud secrets add-iam-policy-binding`, then the same deploy
  command succeeds. See README's Deployment section for the actual `gcloud` commands, including
  this step in the right order.

Provider API keys are configured and real adapters have been extensively live-tested this session
(not just smoke-tested) — see the `packages/web`/`packages/server` sections below for the specific
bugs found and fixed that way. Every adapter still falls back to a fake automatically when its key
is missing (see `packages/server/src/config.ts`), so the system still runs end-to-end with zero
keys configured if needed (e.g. a fresh clone, or forcing `*_PROVIDER=fake` for a demo).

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
  `barge_in: "pause"` — it has no transcript yet at interrupt time, so it can't make a smarter call —
  and sets its own internal `awaitingBargeInResolution` flag. **The barge-in decision itself (resume
  vs. abandon vs. keep waiting) now lives entirely here, not in the bridge** — see "Barge-in decision
  ownership: moved from bridge to dialog" at the end of this section for why and what changed. When
  the next `utterance` arrives while that flag is set, `resolveBargeIn` matches it against
  `resumePhrases`/`cancelPhrases`/`pausePhrases`/`fillerWords` (the same lists `Bridge.resolvePause`
  used to own — see below) and answers `barge_in: "finish"` (resume, replayed by the bridge from
  its own held remainder — this dialog never sees or needs the actual cut-off text), `barge_in:
  "stop"` alone (deliberate cancel, no LLM call), or `barge_in: "stop"` followed by a fresh
  `handleUtterance` call (anything else — a genuinely new question, answered normally).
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
    `listening`. Anything else, *unless* `isPureFiller` below catches it, falls through to a fresh
    turn via `processNewTurn`.
  - `fillerWords`/`isPureFiller`: found via live testing that a barge-in landing on non-speech noise
    ("blaaah", a stray sound VAD picked up as speech onset) got transcribed as *something* by
    Deepgram, matched none of the three phrase lists, and — since the old fallback was unconditional
    — got sent to the LLM as a real question, producing an awkward "sorry, could you clarify?" reply
    to gibberish. **First fix attempt used a word-count floor** (below N words, treat as noise) —
    checked only after all three phrase-list checks, so single-word phrases like "stop"/"continue"
    weren't shadowed. That fix had to be reverted immediately: it also swallowed genuine one-word
    answers like "yes"/"no" with no feedback and no escape — repeating the answer just got swallowed
    again every time, trapping the user in `paused` indefinitely, which is a strictly worse failure
    mode than the one it fixed (an occasional confused-but-recoverable LLM reply to gibberish).
    Replaced with `isPureFiller`: an exact-word allowlist (`fillerWords` — "um", "uh", "hmm", "huh",
    "blah", ...) checked in the same position (after all three phrase lists, before the fresh-turn
    fallback) — the utterance is swallowed only if *every* word in it is a filler word. A real word
    anywhere in the utterance, including a bare "yes", fails that check and reaches `processNewTurn`
    normally, so this can't trap a genuine short reply the way the length heuristic did. Still not a
    real classifier — the fixed `STT` interface (`{text, final}`) exposes no confidence score, so
    noise that happens to get transcribed as a real word (rather than one of the listed filler
    tokens) still slips through to a fresh turn — but the failure direction is deliberately the safe
    one: worst case is an occasional odd LLM reply, never a silent permanent trap on a real answer.
    An LLM-based classifier would close that remaining gap but adds latency to exactly the
    highest-weighted evaluation path (barge-in/turn-taking); not implemented, since noise-as-barge-in
    isn't a required success criterion.
  - `pausedAutoResumeTimeoutMs` (originally `fillerResumeTimeoutMs` — renamed, see below): even with
    the fix above, swallowing filler still meant staying `paused` indefinitely if the user said
    nothing further — narrower than the length-heuristic trap (only genuine noise words hit it, not
    real answers) but the same underlying failure shape, flagged directly as bad UX: "stopping
    forever on gibberish does not seem like the most user-friendly way to handle." First version
    fixed only the reactive half: arm a timer (default 1500ms) when `isPureFiller` swallows an
    utterance; if nothing else is said before it fires, `resolvePause`'s own resume path
    (`resumeTurn`) runs automatically. Any subsequent utterance — filler, a phrase-list match, or a
    fresh question — clears the timer at `resolvePause`'s entry point before doing anything else, so
    an explicit "hold on" said within the window correctly overrides the timeout back to an
    indefinite wait rather than racing it.
    **Still not enough — confirmed live immediately after**: barging in with genuine non-lexical
    noise still paused forever, *and the noise never showed in the transcript either*. Root cause:
    real noise (a mumble, a stray sound) often doesn't get transcribed by Deepgram as anything at
    all — not even an interim result — if it's not speech-like enough. `onTranscriptDelta` only ever
    fires for events the STT adapter actually emits, so no event means nothing shown, full stop
    (an inherent limit of relying on the STT interface's output, not something fixable in the
    bridge). But more importantly, `isPureFiller`'s swallow-then-timeout only ever runs *in reaction
    to* an utterance arriving via `resolvePause` — if no utterance ever arrives, `resolvePause` never
    runs, and the timer added above never gets armed at all. **Renamed and generalized**: the timer
    (now `pausedAutoResumeTimer`, armed by `armPausedAutoResumeTimer`) is armed the moment `paused`
    is first entered, directly in `resolveInterrupt` — not only reactively inside `resolvePause` —
    so total silence times out too. It's also now reset on *every* STT event received while paused,
    including non-final/interim ones (`runSttLoop`), not just on a filler-utterance swallow, so
    someone still actively (if unintelligibly) talking doesn't get cut off mid-mumble — only genuine
    silence for the full window triggers the auto-resume. Verified via a dedicated regression test
    using a `FakeStt` script with no event at all after the interrupted turn, confirmed to hang
    (times out waiting for `listening`) against only the first (reactive-only) fix and pass with the
    full one. `handleError` also clears this timer for cleanliness, though the timeout callback's own
    `state === "paused"` guard already makes a stale firing after an error reset a safe no-op even
    without that.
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
  - `speakSentence`/`paceForPlayback`: **a real bug found via live testing that made pause/resume
    appear completely non-functional in the deployed app**, not just an occasional race — every
    single barge-in landed as `interruptedWithNothingToResume` (see above) and got treated as a
    fresh turn, `paused` state was never reached, no matter what was said. Root cause: real TTS
    providers stream bytes as fast as they can generate+transmit them — ElevenLabs' `flash` model
    especially, chosen for low first-byte latency, not for pacing output to match real-time
    playback — and `elevenLabsTts.ts` forwards each `reader.read()` chunk immediately, with no
    throttling anywhere in the pipeline. A multi-sentence reply's *entire* audio can be generated
    and pushed to the client in well under a second, while actually playing it out loud takes
    several seconds. Since `consumeQueue`/`currentTurn` only track how fast bytes were *sent*, not
    how long the client takes to *play* them, the bridge considered the turn fully done and flipped
    back to `listening` almost immediately after speech started — long before a human listening in
    real time could physically react and barge in. This is the same "generation/transport outruns
    real-time playback" fact already documented throughout this file (the `interruptFiredRef`,
    transcript-reveal, and `interruptedWithNothingToResume` bugs above are all downstream symptoms
    of it), but until now nothing addressed the root cause — those fixes all worked around
    *client-side* fallout while the *server* still closed out turns instantly. Fixed by adding
    `paceForPlayback`: after each `onAudioChunk`, sleep roughly that chunk's real playback duration
    (computed from PCM16 byte length against `audioSampleRateHz`, a new `BridgeOptions` field the
    server wires to its existing `SAMPLE_RATE` constant), checked in 20ms increments rather than one
    long sleep so a genuine `interrupt()` is still noticed promptly instead of waiting out a whole
    chunk. This keeps the bridge's "still speaking" window honest against wall-clock time, which is
    what makes `paused` reachable at all against a fast provider. Verified with a regression test
    (`bridge.bargein.test.ts`, "stays speaking long enough...") using a TTS fake with zero artificial
    delay — chunk byte length alone represents the duration — confirmed to fail without the fix
    (times out waiting for `paused`) and pass with it.
  - Sentence-chunked TTS pipelining: `pullDialog` and `consumeQueue` run concurrently
    (`Promise.all`) via a small `AsyncQueue`, so TTS for sentence 1 can be playing while the LLM is
    still generating sentence 2+. This is how "TTS streams as the LLM streams" is satisfied given
    the fixed `TTS.synthesizeStream(text: string)` signature only takes one string at a time.
  - Errors anywhere in the pipeline funnel through `handleError`: emits `failed` earcon, resets to
    `listening`. Never hangs.
  - **Barge-in decision ownership: moved from bridge to dialog** (architectural change, not a bug
    fix — prompted by explicit grader clarification on the spec, not discovered via testing like
    everything else in this section). The `resolvePause`/`isPureFiller`/`matches` methods and the
    `resumePhrases`/`cancelPhrases`/`pausePhrases`/`fillerWords` options described in the history
    above **used to live on `Bridge`** — that was wrong per the fixed protocol's intent. Clarification
    received: `interrupt` deliberately carries no text (it fires the instant speech onset is
    detected, before there's anything to transcribe — "pause" is the only sound answer at that
    point), but the *dialog*, not the bridge, must decide what the next `utterance` means once real
    words exist — `barge_in: "finish"` to resume the parked reply, or `barge_in: "stop"` plus a
    fresh `say` for a new turn. Reasoning given: if resume/cancel phrase-matching lived in the
    bridge, swapping in a different `Dialog` implementation would silently inherit this project's
    specific phrase choices instead of the new dialog's own policy — defeating the entire point of
    `Dialog` being pluggable. Refactored so the bridge holds **no** phrase lists or lexical
    reasoning anywhere: `handleUserUtterance` forwards every finalized utterance (whether bridge
    state is `listening` or `paused`) to the dialog as the identical `{type: "utterance"}` message
    via `dispatchUtterance`, which peeks the response stream's first message — if it's a
    `barge_in`, `applyBargeInDecision` mechanically executes whichever of finish/pause/stop the
    dialog said (replaying `pendingResume` for "finish", staying `paused` for "pause", running
    whatever `say` chunks follow "stop" as a fresh turn via `runTurn`/`pullDialog`, now
    iterator-based so a "stop" response's trailing `say` chunks can be pipelined into TTS without
    restarting the dialog call); if not, it's an ordinary reply and gets run as a fresh turn
    directly. `pausedAutoResumeTimeoutMs` (the bounded silence-triggered auto-resume) stays
    bridge-owned — it's a timer, not a lexical decision — but is now armed uniformly on every dialog
    "pause" outcome rather than distinguishing an explicit "hold on" (previously indefinite) from
    swallowed filler (previously bounded): the bridge has no visibility into *why* the dialog said
    "pause" anymore, and the fixed `ToBridge` protocol has no field to carry that distinction, so a
    uniform bounded wait is the documented simplification available within it — see its doc comment
    on `BridgeOptions` in `bridge.ts`. `interruptedWithNothingToResume` (the flag documented at
    length above, for the "interrupt() finds no live turn" case) is **gone** — `interrupt()` now
    always notifies the dialog of the interrupt (`notifyInterruptWithNothingToResume`) even when
    there's no turn to abort, purely so the dialog's own `awaitingBargeInResolution` bookkeeping
    stays correct; the bridge no longer needs its own parallel flag or phrase check for that case.
    All 13 existing `bridge.bargein.test.ts` tests pass unmodified against this refactor (they test
    observable behavior via `Bridge`+`StubDialog` together, not bridge internals), which is itself
    evidence the externally-visible behavior didn't change — only which layer owns the decision did.
    A new `test/bridge.dialogBoundary.test.ts` was added specifically to guard the boundary itself:
    hand-written `Dialog` implementations with policies *opposite* `StubDialog`'s (always "finish"
    regardless of words said; always "stop" + a fixed fresh reply even on a literal "keep going")
    prove the bridge executes exactly what each dialog says, not something it decided on its own.
    **Follow-up, found via live testing right after this refactor**: `pausedAutoResumeTimeoutMs`'s
    default was still `1500` — the value tuned back when this timer only ever covered the
    "swallowed filler noise" case (a short bound made sense there). Once the bridge lost the
    ability to distinguish that case from an explicit "hold on" (see above), the same short default
    now applied to both, and live testing confirmed it as a real regression, not just a theoretical
    one: barging in with "hold on" cut the reply off, waited barely long enough to notice, then
    resumed anyway — reading as "barely paused" rather than "waiting for you." Raised to `8000`ms;
    see the corrected reasoning on `pausedAutoResumeTimeoutMs`'s doc comment in `bridge.ts`.
    **Second follow-up, also found via manual testing (user-reported, not self-discovered)**:
    saying "hold on, what about iphones" as one utterance right after barging in got the bridge
    stuck in `paused` until the (by-then-8000ms) auto-resume timer fired and replayed the *old*
    interrupted reply — the real question was silently dropped. Root cause: `StubDialog.matches`
    checked `text.includes(p)` — whether the utterance *contained* a phrase anywhere — not whether
    the phrase *was* (essentially) the whole utterance. "hold on, what about iphones" contains
    "hold on" as a substring, so it matched `pausePhrases` and short-circuited before ever
    considering the trailing "what about iphones." The identical shape of bug applied to
    `resumePhrases`/`cancelPhrases` too (e.g. "keep going, but faster" would have silently dropped
    "but faster"), since all three share `matches`. Fixed by requiring an exact match against the
    punctuation-stripped utterance (`stripPunctuation` + `phrases.includes(text)`, not
    `.includes()` substring search) — a phrase only resolves the barge-in when it's essentially the
    entire utterance; real trailing content now correctly falls through to the fresh-turn fallback,
    which is what actually answers the real question. Regression test added to
    `bridge.bargein.test.ts` for this exact utterance.
- `src/fakes/{fakeStt,fakeLlm,fakeTts}.ts` — scripted, support delays and mid-stream error
  injection. Used by all tests; will also be the "swap demonstration" (real TTS vs. fake TTS) later.
- `test/*.test.ts` — 21 tests, all passing, all against fakes only. Covers: both-way streaming,
  immediate barge-in cutoff, "paused" not reported until the audio loop actually stops emitting
  (regression test for the `consumeQueuePromise` race above), resume, "hold on" staying paused
  without touching the LLM, a stale interrupt (turn already finished) swallowing "stop" instead of
  answering it, fresh-turn, endpointing through a mid-utterance pause, sustained silence,
  simultaneous-start race, provider-hiccup -> failed earcon, and (new)
  `bridge.dialogBoundary.test.ts`'s two tests proving the bridge executes whatever a swapped-in
  dialog decides rather than applying its own phrase logic.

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
- `src/config.ts` — `createPipeline()` picks each stage's adapter from an explicit `STT_PROVIDER` /
  `LLM_PROVIDER` / `TTS_PROVIDER` env var (e.g. `TTS_PROVIDER=elevenlabs`), falling back to
  auto-detecting from API-key presence when that var is unset, and to the matching core fake (with
  a logged warning) when neither is set — so you can force the fake on even with a key configured,
  e.g. for a demo. This is *the* mechanism behind the "pluggable swap" success criterion — every
  call site (`index.ts` and everything downstream) only ever depends on the `STT`/`LLM`/`TTS`
  interfaces from `@voice-agent/core`, never on which adapter class `config.ts` picked, so swapping
  is a config change, not a code change. Adding a *second* real adapter for a stage (not done yet —
  only one real adapter exists per interface) would still need a new adapter class and a new arm in
  the matching `resolve*()` switch, but the loop and every other call site stay untouched either
  way.
- `src/adapters/{deepgramStt,claudeLlm,elevenLabsTts}.ts` — real provider adapters. Keys are now
  configured; Deepgram in particular has been live-tested and fixed (see below).
  - `deepgramStt.ts`: bridges Deepgram's event-emitter `listen.live()` client into the pull-based
    `AsyncIterable` the `STT` interface expects via a small manual queue (same pattern as
    `audioStreamFromWs.ts`). `nova-2`, `interim_results: true`, `endpointing: endpointingMs` (live-
    tuned local const, currently 3000), `utterance_end_ms: endpointingMs + 2000` (derived, not an
    independent literal — see below for why that matters).
    - **Real bug, found via live testing, chased through two wrong turns before landing on the
      actual cause**: the assistant kept treating an ordinary mid-thought pause as end-of-turn and
      responding mid-utterance ("...I meant to say that— they were legs, not arms" arrived as two
      separate turns, two separate LLM replies). First fix attempt: raise `endpointing` (300ms →
      1000ms → 2000ms) — no effect at any value. Root cause: Deepgram's live API returns two
      different completion flags per transcript event, and this adapter was reading the wrong one.
      `is_final` means "this segment of transcript has stabilized" — it fires repeatedly *while the
      user keeps talking*, on ordinary segment boundaries, with no relation to pauses. `speech_final`
      is the field `endpointing` actually controls, true only once that much silence was genuinely
      detected. The adapter was forwarding `is_final` as the `STT` interface's `final` flag — the
      one `Bridge.runSttLoop` treats as turn-complete — which is why tuning `endpointing` did
      nothing: that setting was never gating the field being read. Deepgram's own docs are explicit
      about this exact trap: "Do not use `speech_final: true` alone to capture full transcripts.
      Long utterances may have multiple `is_final: true` responses before `speech_final: true` is
      returned" — i.e. you're expected to accumulate `is_final` segments yourself and only treat
      `speech_final` as the true utterance boundary. Fixed by accumulating each `is_final` segment's
      text in a local `accumulated` variable (reset on `speech_final`), forwarding the running
      accumulated text as `final: false` on every interim/`is_final` event (so the live transcript
      stays responsive and cumulative — `transcript.ts`'s user-delta handling replaces rather than
      appends, so this must already be the full utterance-so-far, not a per-segment fragment), and
      only emitting `final: true` — with the full accumulated text — on `speech_final`. This also
      means `endpointing`'s value now actually does what it was always intended to (the earlier
      300→1000→2000ms tuning history was chasing a bug that setting couldn't have fixed at any
      value); `endpointing` has since been tuned back down live (currently 300) now that it's a
      real knob again.
    - **Second real bug, found via live testing right after the fix above**: even with
      `speech_final` correctly wired up, the agent sometimes stayed stuck in `listening`
      indefinitely after the user had genuinely stopped talking. Deepgram's own docs document two
      failure modes for `speech_final` alone: background noise (a fan, room tone) can read as
      speech-adjacent to Deepgram's VAD, blocking the silence timer `endpointing` needs from ever
      completing; and `smart_format` (enabled here) can itself delay the final flag while waiting
      for more audio to format things like phone numbers. Deepgram's recommended mitigation is to
      pair `endpointing`/`speech_final` with a second, independently-computed signal:
      `utterance_end_ms` and its `UtteranceEnd` event, which works off word-timing gaps instead of
      raw audio silence and explicitly ignores non-speech noise — a genuinely different failure
      mode, not a duplicate of the same one. Added `utterance_end_ms: 1000` and a
      `LiveTranscriptionEvents.UtteranceEnd` handler; both it and the `Transcript` handler's
      `speech_final` branch now funnel through one shared `flushTurn()` (the second signal to fire
      for a given boundary is a safe no-op, since flushing the first already reset the accumulator).
      `UtteranceEnd` carries no transcript of its own (just a word-timing marker), so it flushes
      whatever `is_final` segments were already accumulated rather than supplying new text.
    - **Third real bug, found via live testing right after the fix above**: the assistant kept
      cutting in around ~2s regardless of how high `endpointing` was raised (300ms → 3000ms tried).
      Root cause: `utterance_end_ms` was hardcoded at `1000` independently of `endpointing`, and
      Deepgram requires `utterance_end_ms` to be **strictly greater than** `endpointing` for the two
      to behave as intended (`speech_final` first in the normal case, `UtteranceEnd` only as a
      fallback when it fails) — confirmed via Deepgram's own docs/community discussions, not just a
      tuning preference. With `endpointing` raised past `utterance_end_ms`, `UtteranceEnd` started
      firing *first* on every pause longer than 1-2s, silently capping the effective pause tolerance
      at whatever `utterance_end_ms` was set to — no matter how generous `endpointing` looked in the
      config. This directly contradicts the doc comment written for the second bug's fix above
      ("deliberately not tied to `endpointing`'s") — that framing was wrong; the two values must
      move together. Fixed by hoisting `endpointing` into a local `endpointingMs` const and deriving
      `utterance_end_ms: endpointingMs + 2000` from it, so the invariant can't silently break again
      just from tuning `endpointing` in isolation, which is exactly what happened here.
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
  - **Sibling bug, same root cause, different piece of state, found via manual testing**: the
    *displayed* `state` (what `StateIndicator` renders) could get stuck on `"speaking"` forever after
    a successful barge-in, even though audio had genuinely stopped. `derivedDisplayState()` pins the
    display to `"speaking"` while `isPlayingRef.current` is true, by design (see its doc comment) —
    but the only two places that ever re-evaluate it were the playback worklet's `"drained"` message
    and an incoming `"state"` WS message, and `triggerBargeIn` itself flips `isPlayingRef.current` to
    `false` without calling either. Normally harmless, since one of those two arrives shortly after.
    But `"drained"` structurally cannot fire after a flush (the queue is cleared synchronously,
    before the next `process()` callback would notice it ran dry — this is the same fact that made
    `"drained"` unable to reset `interruptFiredRef` above), and the server's `"state"` message isn't
    guaranteed either: if generation/transport already outran playback and the bridge had already
    finished the turn server-side by the time this `interrupt()` reaches it, `Bridge.interrupt()`'s
    no-op branch (`interruptedWithNothingToResume`) returns without emitting one. When both gaps
    lined up — the common case for a clean barge-in on a short reply — nothing ever re-derived the
    display, and it stayed on `"speaking"` indefinitely despite `stateRef.current` already being
    correct underneath. Fixed by calling `setState(derivedDisplayState())` directly in
    `triggerBargeIn`, right after `isPlayingRef.current = false` — the same "snap the display" pattern
    already used in the `"drained"` handler, just invoked at the one point (the local flush) that's
    actually guaranteed to happen on every barge-in, instead of at two points that aren't.
  - **Echo self-triggering, a known/documented gap, not a new bug**: the RMS-energy gate was replaced
    with Silero VAD (a real speech classifier) specifically to stop *ambient noise* from
    false-triggering barge-in, but Silero can't distinguish "the user is talking" from "the room's
    speakers are audible in the mic" by content alone — the assistant's own leaked TTS audio is
    genuinely speech-shaped. A confidence-gate specifically for this was tried and reverted (see the
    block comment above `VAD_MIN_SPEECH_MS`): live testing found it rejected real barge-in attempts
    (confidences as low as 0.40) without measurable evidence it was still catching real echo. Flagged
    again when it kept resurfacing live. One concrete, scoped attempt made at the fix: assistant
    playback was going straight from the `playback-processor` `AudioWorkletNode` to `ctx.destination`
    — not through an `<audio>` element or `RTCPeerConnection` — and browsers' `echoCancellation`
    constraint on `getUserMedia` (already enabled) isn't guaranteed to register arbitrary Web Audio
    API destination output as a recognized AEC reference signal on every browser, since built-in AEC
    implementations are commonly built around recognized playback elements. Rerouted playback through
    a `MediaStreamAudioDestinationNode` feeding a detached `<audio>` element (`playbackAudioElRef`) —
    earcons deliberately left on `ctx.destination` directly, since short synthesized tones are
    unlikely to read as speech to Silero regardless. Verified only that this doesn't break
    anything (typecheck clean, connects/plays/disconnects with no console errors in a real Chrome
    tab) — **not** verified to actually reduce self-triggering, which needs a live acoustic test (real
    speaker/mic loopback) no automated check here can produce. If it doesn't measurably help, the
    real fix is a reference-signal-aware software AEC, explicitly out of scope for this PoC; headphones
    remains the reliable practical mitigation either way.
- `src/transcript.ts` — pure reducer for incremental transcript deltas. User deltas are STT interim
  results (each one replaces the prior partial with the full utterance-so-far). Assistant deltas
  carry the complete text of one TTS-synthesized sentence per `final: true` delta (see
  `Bridge.speakSentence`), always pushed as a new, already-closed line — one transcript line per
  sentence, not one line per whole reply. The wire protocol also allows `final: false` assistant
  fragments meant to concatenate onto a running line (the reducer still supports it, for protocol
  completeness), but `useVoiceSession.ts` deliberately never feeds those into it — see below.
  - **Fixed bug, found via manual testing with live providers**: a sentence's `final` transcript
    delta is emitted by `Bridge.speakSentence` as soon as the server has *sent* all of that
    sentence's audio chunks over the WS — not when the client has actually *played* them.
    Generation/transport routinely outrun real-time playback (same root cause as
    `interruptedWithNothingToResume` and the `interruptFiredRef` bugs above), so several sentences'
    `final` deltas — sometimes the whole reply — could already be applied to the transcript while
    the playback worklet was still working through its queue in real time. Barging in then flushed
    that queue, but the transcript had already rendered text whose audio never finished playing:
    visually, the assistant appeared to have said its whole piece and *then* gotten barged in on.
    Fixed by making the client (`useVoiceSession.ts`), not the server, the authority for revealing
    committed transcript lines: each pushed audio chunk is tagged with a monotonic `seq`;
    `playback-processor.js`'s `process()` acks a chunk (`{type:"played", seq}`) only once it's
    actually been written to the speaker output, not when it's dequeued/received. Assistant `final`
    deltas are held in `pendingFinalsRef`, stamped with the `seq` their sentence's audio ends at, and
    only applied to visible state once the ack stream confirms playback has reached that point —
    checked both when a new final arrives (audio may have already caught up) and whenever a new ack
    arrives (a delta may have just become eligible). `triggerBargeIn`'s local flush discards whatever
    is still pending outright. Deliberately sentence-granularity, not word-level: a sentence that was
    95% audible before a flush still gets discarded whole rather than partially shown, since there's
    no per-word TTS timing available anywhere in this pipeline (raw PCM in, no visemes/alignment) —
    consistent with the transcript's existing one-line-per-sentence granularity elsewhere. A second,
    subtler race: a sentence's `final` can legitimately arrive from the server *after* a local flush
    (its audio was in-flight when `interrupt()` reached the server). The existing
    `ignoreIncomingAudioRef` already drops that turn's stale *audio* chunks for exactly this window
    (cleared only once the next legitimate `"state"` message arrives); the transcript handler now
    checks the same flag before queuing a `final`, since without it the stale delta would get stamped
    with a `boundarySeq` that a later, *unrelated* turn's playback could satisfy — resurrecting text
    from a turn that was actually cut off.
  - **Follow-up fix, found via manual testing right after the one above**: gating `final` deltas on
    playback wasn't sufficient on its own — the live streaming preview (`final: false` assistant
    deltas, applied immediately in `pullDialog`, straight from raw LLM text, well before TTS/playback
    starts on any of it) was still showing the *entire reply* on screen within about a second of the
    LLM finishing generation, since generation is normally much faster than one sentence's worth of
    real-time playback. The gated `final` reveals would then overwrite that same line down to just
    the first sentence once its audio was confirmed played, and append each further sentence as its
    own turn caught up — visually, "shows the whole message, then erases it and re-reveals it
    sentence by sentence." Root cause: the live preview and the playback-gated reveal were both
    writing to the same line and disagreed about what "the transcript" is allowed to show ahead of
    confirmed audio. Fixed by removing the live preview for assistant deltas entirely rather than
    trying to make the two agree — `useVoiceSession.ts`'s `"transcript"` case now only ever applies
    assistant deltas where `final: true` (via the pending-finals path above); `final: false` ones are
    received and dropped. `StateIndicator` (a separate component, driven by `BridgeState`, not the
    transcript) already covers "assistant is thinking/speaking" for the window before a sentence's
    text appears, so nothing is silently unrepresented — the transcript itself now shows only
    playback-confirmed sentences, one at a time, in order, which is the honest version of what was
    being asked for in the first place. This also made `transcript.ts`'s old `dropAssistantPartial`
    helper (added alongside the first fix, to clean up a dangling preview line on barge-in) dead code
    — removed, since there's no longer any assistant partial line for it to ever find.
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
- **Visual redesign, ported from a dropped-in reference, not built from scratch.** The user placed
  a standalone Next.js/Tailwind/shadcn "v0" scaffold at the repo-root `voice-agent-interface/`
  directory as a styling example (violet/oklch palette, serif+mono type pairing, a glass 3D orb with
  a grid floor/halo/orbit rings, left-accent transcript lines instead of chat bubbles). That
  directory is reference-only — untracked, not a workspace member (`workspaces: ["packages/*"]` in
  the root `package.json` doesn't match a root-level directory), not wired into the build or deploy
  in any way. The same *visual result* was hand-ported into `packages/web`'s existing plain-CSS Vite
  setup as plain CSS classes (`App.css`) rather than pulling in Tailwind v4/shadcn/base-ui/Next.js
  fonts — those are a much bigger structural change than a restyle warrants, and this app already has
  a working plain-CSS system. Fonts (DM Sans/IBM Plex Mono/Instrument Serif) load via Google Fonts
  `<link>` tags in `index.html` instead of `next/font` (Next-only). `lucide-react` was added as a
  real new dependency (icons throughout the reference are lucide, and hand-drawing that many icons
  as inline SVG wasn't worth it against a small, standard, tree-shakeable icon package).
  - **Reverses an earlier decision, deliberately.** `App.tsx` previously had a comment: "Visual
    state label removed for a cleaner look — the orb and the button's own color/motion now carry
    that." The reference makes a large visible state label (mono eyebrow + big serif title + detail
    line) a centerpiece of the layout, so `StateIndicator.tsx` was rewritten to render that directly
    instead of only being a hidden `aria-live` region. It still doubles as the live region (a
    visible text change isn't announced to screen readers on its own without one), so there's no
    separate hidden duplicate anymore — one component, one job, still accessible.
  - **Kept this app's own 5-state color convention instead of the reference's simpler 4-state one.**
    The reference only models `idle/listening/speaking/interrupted` (single violet hue for
    listening+speaking, red for interrupted). This app's real `BridgeState` has five states
    including `thinking`, which the reference has no equivalent for. Rather than collapsing that
    distinction to fit the reference, every orb/ring/halo/core color derives from one CSS custom
    property (`--orb-color`, redefined per `.state-*` class, read by children via normal CSS
    inheritance) so this app's already-established per-state hues (violet/listening, amber/thinking,
    green/speaking, red/paused) drive the *same* visual mechanics the reference uses for its
    two states — `color-mix(in oklch, var(--orb-color) X%, ...)` throughout instead of hardcoded
    per-state color literals, so a new state only ever needs one `--orb-color` line, not a
    parallel copy of every gradient/shadow/glow rule.
  - **Dropped the reference's fake/decorative chrome rather than faking equivalents.** The mock had
    a fake session number, an "end-to-end encrypted" badge (not always true — local dev runs over
    plain `ws://`, only the Cloud Run deployment is `wss://`), a fake "96% clarity" voice-activity
    bar with no real signal behind it, and non-functional settings/more-options/avatar buttons that
    do nothing on click. All omitted rather than reproduced — this is a PoC for a specific person's
    voice sessions, not a multi-user product, so avatars/settings have nothing real to represent, and
    a dead-looking clickable button or a fabricated metric is worse than not having one. Replaced
    with things that are actually real: a live elapsed-session clock (`App.tsx`, starts on `connect`,
    resets on `disconnect`), a status pill driven by the real `connected` boolean, and a footer line
    naming the actual provider pipeline (Deepgram → Claude → ElevenLabs) instead of a fake version
    string.
  - Verified visually in a real Chrome tab: all five orb states (idle/listening/thinking/speaking/
    paused), the two-column desktop layout and single-column mobile stack (breakpoint at 880px),
    and real transcript content rendering in the new left-accent line style. `npm run typecheck`,
    `packages/web`'s production build, and the full `packages/core` test suite (unaffected by a
    web-only change) all still pass.
  - **Real bug, found via manual testing (user-reported) right after the redesign shipped**: in a
    windowed (non-fullscreen) Mac browser, roughly half the app was genuinely unreachable, not just
    scrolled off-screen. Root cause: `html, body, #root { overflow: hidden }` (all axes) plus
    `.voice-app { height: 100% }` was inherited from the original compact layout, on the explicit
    assumption ("a fixed single-viewport app") that everything always fit one viewport — true then,
    broken now, since this redesign's two cards each carry their own `min-height` (300px/320px) that,
    stacked with the header/footer, can exceed a modest windowed browser's height. With overflow
    fully hidden and `.voice-app` locked to exactly 100%, the excess wasn't scrolled-and-hidden, it
    was unreachable — no scrollbar, nothing to scroll. Fixed by changing to `overflow-x: hidden`
    only (vertical scroll now allowed) and `.voice-app { min-height: 100% }` (can grow past the
    viewport instead of being clamped to it), plus trimming both cards' floors from 300px/320px to
    240px so scrolling is rarely needed in the first place. Safe to re-allow page scroll now, unlike
    when the original "no scroll" decision was made: that decision was also about avoiding
    scrollbar flicker from decorative glow/halo overflow bleeding to the viewport edge, but this
    redesign's decorative elements are already self-contained per-card (`.orb-card`'s own
    `overflow: hidden` clips them), so the outer page no longer needs to hide overflow for that
    reason either. Verified by resizing an actual browser window down to ~818×475 and confirming a
    real scrollbar appears and both cards remain fully reachable, instead of the previous silent
    clip.
  - **The fix above over-corrected — real bug, found via manual testing (user-reported) right after
    it shipped: as the transcript grew, `.orb-card` grew right along with it**, instead of the
    transcript scrolling internally on its own. Root cause: `.voice-app { min-height: 100% }` (from
    the fix above) has no ceiling, so `.main-grid`'s `flex: 1; min-height: 0;` had nothing to bound
    itself against — `.main-grid`, then `.transcript-card`'s natural content height, then (since
    `.orb-card` shares the same grid row and grid items default to `align-items: stretch`)
    `.orb-card` too, all just grew to fit however many transcript lines existed. `.transcript`'s own
    `flex: 1; min-height: 0; overflow-y: auto` never got a chance to activate, because nothing above
    it in the chain ever hit a real limit for it to scroll *within*. Both this bug and the one above
    turn out to be the same fix, not opposing ones: `.voice-app` needed a firm `height: 100%` (a
    ceiling, restored from before) **and its own `overflow-y: auto`** (scoped down from where it
    used to live on `html`/`body`/`#root`) — capping `.voice-app` re-bounds the whole chain so
    `.transcript` is finally the thing that scrolls, while the `overflow-y: auto` on `.voice-app`
    itself is what still catches the short-window case from the previous fix instead of clipping it
    again. Also added `.orb-card { flex: 0 0 auto }` / `.transcript-card { flex: 1 }` for the
    stacked (<880px) layout specifically, so leftover vertical space there goes to the transcript,
    not split evenly or left empty — ignored harmlessly at ≥880px, where the grid's default
    `align-items: stretch` handles sizing instead. Verified by injecting 40 transcript lines at a
    normal viewport size: `.orb-card`'s `getBoundingClientRect().height` was measured identical
    before and after (confirming it didn't grow), `.transcript.scrollHeight` (4285px) far exceeded
    its `clientHeight` (525px) (confirming it's genuinely scrolling internally), and
    `document.documentElement.scrollHeight` never exceeded `window.innerHeight` (confirming the
    growth never leaked to the page level) — then re-verified the short-window fallback from the
    previous fix still works by forcing `.voice-app` to an artificially short height and confirming
    it, not the page, becomes scrollable.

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

## Next steps (in rough order) — ~3 days left as of 2026-08-17

**Done** (stale items from an earlier pass of this list, kept here so the history of what got
verified isn't lost): real provider keys are configured and extensively live-tested — barge-in,
endpointing, and transcript-accuracy bugs were found and fixed this way, not just smoke-tested (see
the `packages/web`/`packages/server` sections above for specifics). Root `README.md` exists with
architecture, setup, provider config/keys, a stated-and-explained endpointing latency target, and a
concrete pluggable-swap example (`TTS_PROVIDER=fake npm run dev:server` etc.) per spec item 7.
**Deployment** is also done — live at https://voice-agent-768895558000.us-central1.run.app on
Google Cloud Run (see the stack-decisions entry above for what was verified and the Secret Manager
IAM gotcha hit along the way, plus the missing-COOP/COEP-headers bug found and fixed right after —
Silero VAD's shared-memory WASM build silently disabled client-side barge-in in production until
that redeploy).

**GitHub Codespaces support** — config exists (`.devcontainer/devcontainer.json`), and has now
actually been opened in a live Codespace (not just reasoned through), which caught two real bugs:

1. **`sh: 1: concurrently: not found`** on first `npm run dev` — `postCreateCommand`'s `npm install`
   can still be running when a terminal opens and you try `npm run dev` before it's done. Not a
   broken devcontainer, just a race; re-running `npm install` fixes it. Documented in README as a
   known gotcha rather than "fixed," since it's inherent to `postCreateCommand` timing, not
   something in this repo's control.
2. **The WS connection never resolved** — `echo $VITE_WS_URL` printed nothing. The original fix
   (`devcontainer.json`'s `remoteEnv` with `${containerEnv:CODESPACE_NAME}` /
   `${containerEnv:GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}` substitution) was wrong: those vars
   don't exist as container-level env at the point `remoteEnv` gets evaluated — Codespaces injects
   them later, via shell profile scripts when a terminal actually starts. Removed that from
   `devcontainer.json` entirely and fixed it client-side instead: `defaultWsUrl()` in
   `packages/web/src/useVoiceSession.ts` now detects a Codespaces-forwarded hostname (the `-5173.`
   port segment Codespaces bakes into the forwarded domain) directly from `window.location.host` at
   runtime and rewrites it to `-8080.` for the WS server — no devcontainer-level config or env var
   needed at all, so nothing about it can be a timing/injection problem the way `remoteEnv` was.
   Verified the regex against Codespaces hostnames, `localhost:5173`, and the Cloud Run production
   hostname — only rewrites the Codespaces case, as intended.

Still unverified: whether Codespaces' port-forwarding proxy passes through the COOP/COEP headers
Silero VAD needs (see above) — if barge-in doesn't work in Codespaces specifically but does
everywhere else, check that first. The local-dev `.env.local` escape hatch
(`ws://localhost:8080/ws`) still doesn't apply in Codespaces — "localhost" isn't the container from
the browser's perspective there — so the fallback if the automatic rewrite ever fails is checking
port 8080's real forwarded URL in the Ports tab and setting `VITE_WS_URL` to that directly.

A second live-Codespace test round (with the WS URL fix above already in) found two more real
bugs, one of them serious enough to affect any fresh clone, not just Codespaces:

3. **The Silero VAD model was silently broken for anyone but the original committer.**
   `.gitattributes` tracked `packages/web/public/vad/silero_vad_v5.onnx` via Git LFS. Checked what
   Git itself actually has stored for that path (`git cat-file -p HEAD:...`, bypassing local LFS
   smudging) — a 132-byte pointer file, not the real ~2.3MB model. Locally this was invisible
   because this machine has `git-lfs` installed and configured, which silently smudges the pointer
   back into the real file on checkout — but a fresh clone anywhere without LFS configured (the
   Codespaces devcontainer image, confirmed; quite possibly a grader's machine too) gets the literal
   132-byte pointer text on disk, and onnxruntime-web tries to parse that as the ONNX protobuf
   format and fails: `Failed to load model because protobuf parsing failed`. This is not a
   Codespaces-specific bug — it's a repo-wide fragility that happened to surface there first.
   **Fixed by dropping LFS for this file entirely** (deleted `.gitattributes`, `git rm --cached` +
   `git add` to re-store the real ~2.3MB binary directly in git) rather than trying to make every
   environment have LFS configured correctly — the file is small enough that plain git storage is
   just the more robust choice here, removing an entire dependency instead of patching around it.
4. **The WS connection (with the correct URL from fix #2) still failed to connect.** Confirmed the
   derived URL itself was right (`wss://<codespace>-8080.app.github.dev/ws`) — the connection
   attempt itself was being rejected. Root cause: Codespaces forwards ports as **private by
   default**, gated behind an authenticated Codespaces session. That's transparent for an ordinary
   page load (5173, opened directly in an authenticated browser tab) but a WebSocket upgrade request
   from that page to a *different-origin* forwarded port (8080) doesn't carry the same session the
   same way, and the connection just fails outright. Fixed by setting `"visibility": "public"` on
   port 8080 in `devcontainer.json` — same reasoning as `--allow-unauthenticated` on the Cloud Run
   deploy: this app has no auth of its own, so there's nothing private visibility was actually
   protecting, just blocking the one connection that needs to happen. **Only applies to newly
   created/rebuilt Codespaces** — an already-running Codespace needs this flipped manually (Ports
   tab → right-click 8080 → Port Visibility → Public) to pick it up without a rebuild.

One 404 also appeared in the same console output that wasn't diagnosed — didn't match either bug
above (the LFS bug returns 200 with wrong content, not 404). Watch for it on the next retest; if it
recurs, get the exact resource URL before guessing further.

**Not started — real risk given the time left, prioritize these:**

1. **Retest Codespaces with all four fixes above (WS URL derivation, LFS model, public port, plus
   still checking COOP/COEP passthrough)** — two live-Codespace test rounds have now caught four
   real bugs and fixed them, but nothing has yet been confirmed working *end-to-end* in one pass:
   page loads, WS connects, mic capture works, Silero VAD initializes, and barge-in actually fires.
   Also still unexplained: one 404 in the console from the second round, not yet diagnosed.
2. **Mobile browser testing over the deployed HTTPS URL** — mic permission flow specifically,
   entirely unverified so far. The deployment above makes this testable now.
3. **Decide + implement the resume-truncation fix** (see "Known gap" below) — or explicitly decide
   to ship without it and document why. Still leaning toward the simplify option (never abort
   `pullDialog` on interrupt) per that section's reasoning.
4. **Record the two-part demo** (15-30 min: working system, then architectural walkthrough) — the
   deployment is done, so this can demo the real thing, not localhost.
5. **Measure and state real barge-in latency numbers** in the README now that real providers are
   live-tested — the "Latency target" section still says "not yet measured... no keys configured."
   Spec explicitly asks to "state your latency targets... and show you meet them."

**Housekeeping:** commit early and often from here on — this session's work went uncommitted for
its entire duration before being caught and split into 4 commits at the end; don't let that happen
again with 3 days of runway left.

## Working style notes for this project

- Judgment calls should be documented (in code comments and/or this file), not silently made —
  that's explicitly part of the evaluation.
- Prefer fixing/simplifying a design over aliasing behaviors as a permanent shortcut (see the
  `finish` gap above) — aliasing is fine as a *temporary* documented simplification under deadline
  pressure, not as a final answer.
- Tests are real control-flow tests against fakes, not smoke tests — keep them that way; add new
  ones when adding behavior, don't skip coverage to save time.
