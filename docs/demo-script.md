# Demo part 2 — architectural walkthrough script

Talking points, not a transcript to read verbatim. Have `bridge.ts`, `dialog/stubDialog.ts`,
`config.ts`, and the README open to point at. Target ~7-10 min.

---

## 1. Audio streaming design (~1.5 min)

- We're using raw PCM16 over a single WebSocket, both directions. No WebRTC.
- WebRTC buys you NAT traversal and jitter buffering. We don't need either for a single
  browser-to-server hop.
- More importantly, WebRTC hides exactly the cutoff timing barge-in depends on. Plain WS frames
  give us direct control over when audio stops flowing. That's the whole game here.
- If pushed on "hides how, exactly": WebRTC plays audio out through the browser's internal jitter
  buffer. App code can't reach it. It's adaptive by design — it deliberately grows and shrinks
  playout delay to smooth over network jitter.
- Two problems follow from that. There's no synchronous "flush now" call into it. And the delay it
  adds is variable, so we couldn't measure or bound the gap between "we stopped sending" and "the
  speaker goes silent."
- Our only buffer between server and speaker is one we wrote ourselves — an AudioWorklet ring
  buffer. `flush` clears it synchronously. It's silent by the next render quantum, about 2.7ms.
- Binary frames carry audio. That's the hot path, no envelope. JSON text frames carry everything
  else — state, transcript, earcons, interrupt.
- `ws` tags every frame `isBinary`, so the two never need disambiguating by content.
- The static SPA and the `/ws` endpoint share one origin. That avoids cross-origin mic-permission
  issues, and it's why the Cloud Run deploy serves both from the same service.
- The WS staying open in both directions is also what makes TTS pipelining possible, not just the
  mic-up side.
- Here's why: `TTS.synthesizeStream` only takes one string at a time. So we chunk the LLM reply
  into sentences.
- `pullDialog` and `consumeQueue` run concurrently off a small queue. The moment sentence one is
  complete, it goes to TTS. Its audio comes back and gets pushed to the client over that same open
  socket — while the LLM is still generating sentence two.
- Nothing waits for the full reply before speech starts. That's "TTS streams as the LLM streams."
  And it only works because the socket stays open and push-capable both ways at once. A plain
  HTTP request per stage couldn't pipeline like this.

## 2. Barge-in mechanism and latency (~2.5 min)

- There are two layers here, deliberately. Client-side VAD flushes local audio immediately. The
  server-side interrupt happens fire-and-forget, right behind it.
- The round trip to the server would be too slow to gate audible playback on. So the client
  doesn't wait for it.
- On the client we use Silero VAD. We started with a plain RMS-energy gate, but that false-triggered
  on ambient noise, so we swapped it out.
- On speech onset, we flush the playback worklet's ring buffer synchronously. The next render
  quantum is silent — about 2.7ms. Only then do we send `{type: "interrupt"}` over the WS.
- On the server, `Bridge.interrupt()` is synchronous. No await. It sets `turn.aborted = true` on
  the spot.
- That flag is the actual latency guarantee. Every loop touching the turn checks it before doing
  more work. Cutoff happens on the next chunk, not after the current sentence finishes.
- Here's the one-liner: the latency-critical path is entirely local. Flush first, notify second —
  not the other way around. The server-side decision — pause, resume, or stop — happens
  asynchronously, after the sound has already stopped.
- One bug worth mentioning: real TTS providers stream faster than real-time playback.
- Without pacing, the bridge would close out a turn before a human could physically react. Barge-in
  would be unreachable in practice, not just slow.
- We fixed that with `paceForPlayback` — it throttles server-side emission to match playback
  duration. That's the kind of bug you only find by actually talking to it with real providers.

## 3. Endpointing and turn-taking (~2 min)

- We use two independent signals from Deepgram, not one.
- `speech_final` is silence-based and tunable via `endpointing`. `UtteranceEnd` is word-timing-based
  — it catches background noise or `smart_format` delaying `speech_final`.
- Either signal flushes the turn. If the first one already fired, the second is just a no-op.
- One tuning gotcha: `utterance_end_ms` has to be derived as `endpointing` plus 2000, not set
  independently. Deepgram requires it strictly greater than `endpointing`.
- If it isn't, the fallback signal starts firing first and silently caps your pause tolerance. We
  found this the hard way — raising `endpointing` did nothing until this was fixed, because the
  wrong flag was capping things underneath the whole time.
- Barge-in decision ownership lives in the Dialog, not the bridge. Worth stating explicitly — this
  is an architectural choice, not a bug fix.
- `interrupt()` carries no text. It fires before there's anything to transcribe, so "pause" is the
  only sound answer at that instant.
- But what the next utterance means — resume, cancel, or a genuinely new question — that's a policy
  decision. If phrase-matching lived in the bridge, swapping in a different Dialog would silently
  inherit this project's phrase choices instead of its own.
- So the bridge just executes whatever the dialog decides.

## 4. Pluggable pipeline and dialog protocol (~1.5 min)

- Every call site depends only on the STT, LLM, and TTS interfaces from `@voice-agent/core`. Never
  on which adapter class got picked.
- `config.ts`'s `createPipeline()` resolves each stage from an env var. If that's unset, it
  auto-detects from key presence. If there's no key either, it falls back to a fake, with a
  logged warning.
- Live demo moment: run `TTS_PROVIDER=fake npm run dev:server`. Same key, still in `.env`. The
  swap is a config change, not a code change.
- `Dialog.handle` takes a bridge message and returns an async iterable. That's our own design
  choice, on top of the spec's fixed message shapes — it mirrors the pull-based style of the three
  provider interfaces, for consistency.
- `StubDialog` is one implementation of that interface. The boundary itself is proven by a
  dedicated test — hand-written dialogs with opposite policies, showing the bridge executes what
  the dialog says, not something it decided on its own.

## 5. Key tradeoffs (~1.5 min)

Pick two or three that feel most alive in the moment — don't read all of these:

- WebSocket and raw PCM over WebRTC. We get control over cutoff timing. We give up NAT traversal
  and jitter handling we'd need for a real multi-network deployment.
- A bounded auto-resume timer instead of an indefinite pause. Once the dialog owns the pause
  decision, the bridge can no longer tell "explicit hold-on" apart from "swallowed filler." So one
  timeout value, 8 seconds, has to serve both. Simplicity over precision.
- A filler-word allowlist instead of an LLM-based noise classifier for barge-in gibberish. An LLM
  call adds latency to exactly the highest-weighted eval path — turn-taking. A slightly leaky
  heuristic that fails safe was the right call for a PoC.
- A sentence-granularity transcript, not word-level. There's no per-word TTS timing anywhere in
  this pipeline — raw PCM in, no visemes, no alignment. So a barge-in mid-sentence discards that
  whole sentence from the transcript, even though the audio already played partway.
- Worth actually showing live: barge in mid-sentence. Point out the transcript stops at the last
  fully-played sentence, not mid-word.

## 6. What I'd change with more time (~1 min)

- First, fix resume-truncation properly. Right now, `pullDialog` aborts on interrupt exactly like
  the audio consumer does. So a paused-then-resumed reply only replays whatever had already
  streamed back from the LLM by interrupt time.
- That's usually the whole thing in practice, but it's not guaranteed for long replies or very
  early interrupts.
- I'd lean toward the simpler fix: never abort LLM generation on interrupt, only audio output.
  Then `stop` versus `pause` just becomes "discard the buffered remainder" versus "keep it." That
  removes a three-way branch that isn't earning its complexity.
- Second, word or viseme-level TTS alignment, to close the transcript gap properly instead of just
  documenting it.
- Third, a real reference-signal-aware software AEC for echo self-triggering. Silero can't tell
  "user talking" apart from "assistant's own audio leaking into the mic" by content alone.
  Headphones is the practical mitigation today.
- Fourth, broader device and mobile testing. I've verified desktop Chrome thoroughly. Mobile
  mic-permission flow is still unverified.
