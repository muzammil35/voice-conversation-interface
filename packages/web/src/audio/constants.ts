/**
 * Must match `SAMPLE_RATE` in packages/server/src/constants.ts — every hop
 * of the pipeline (mic capture, wire protocol, STT input, TTS output)
 * assumes this rate so nothing needs to resample except the mic capture
 * worklet, which downsamples once from the browser's native rate.
 */
export const SAMPLE_RATE = 16000;
