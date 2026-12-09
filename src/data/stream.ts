/** Give up a Binance stream that never leaves CONNECTING. A geo-block can blackhole the socket instead of failing fast. */
export const BINANCE_STREAM_OPEN_MS = 4_000;

/**
 * The public kline stream only matches candles that came from Binance.
 * No source yet means the series are still loading, so the stream is still worth trying.
 * Once a fallback venue has supplied candles and Binance has not, skip the socket:
 * its updates would be ignored, and a blocked host can sit on CONNECTING.
 */
export function binanceStreamWanted(sources: readonly (string | undefined)[]): boolean {
  let sawFallback = false;
  for (const source of sources) {
    if (!source) continue;
    if (source.includes("Binance")) return true;
    sawFallback = true;
  }
  return !sawFallback;
}
