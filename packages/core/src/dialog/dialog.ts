import type { FromBridge, ToBridge } from "./protocol";

/**
 * The decision layer, decoupled from the bridge behind this fixed message
 * protocol so a more capable dialog engine can be swapped in without
 * touching the bridge/audio loop.
 */
export interface Dialog {
  handle(msg: FromBridge): AsyncIterable<ToBridge>;
}
