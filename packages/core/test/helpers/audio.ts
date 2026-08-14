import type { AudioStream } from "../../src/types";

/** The fakes ignore their audio input entirely, so an empty stream is enough. */
export async function* emptyAudioStream(): AudioStream {
  // eslint-disable-next-line no-empty
}
