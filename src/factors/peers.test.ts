import { describe, expect, it } from "vitest";
import type { EngineSnapshot } from "../data/engine";
import type { Candle, WatchItem } from "../types";
import { buildPeerMap, buildPeers } from "./peers";

function candles(count: number): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index;
    return { time: index, open: close, high: close, low: close, close, volume: 1 };
  });
}

function snapshot(): EngineSnapshot {
  const series: EngineSnapshot["series"] = {};
  for (const symbol of ["BTC", "ETH"]) {
    series[`crypto:${symbol}:1d`] = { status: "ready", candles: candles(61) };
  }
  series["stock:AAPL:1d"] = { status: "ready", candles: candles(61) };
  return { version: 1, series, deriv: {}, quotes: {}, live: "off", loaded: 3, total: 3 };
}

const items: WatchItem[] = [
  { market: "crypto", symbol: "BTC" },
  { market: "crypto", symbol: "ETH" },
  { market: "stock", symbol: "AAPL" },
];

describe("buildPeerMap", () => {
  it("matches a per-timeframe build and keeps the other market out", () => {
    const snap = snapshot();
    const map = buildPeerMap(snap, items, "crypto");
    expect(map["1d"]).toEqual(buildPeers(snap, items, "1d", "crypto"));
    expect(map["1h"]).toEqual(buildPeers(snap, items, "1h", "crypto"));
    expect(map["1d"]?.map((peer) => peer.symbol)).toEqual(["BTC", "ETH"]);
    const btc = map["1d"]?.find((peer) => peer.symbol === "BTC");
    expect(btc?.ret20).toBeCloseTo(160 / 140 - 1);
    expect(btc?.ret60).toBeCloseTo(160 / 100 - 1);
    expect(buildPeerMap(snap, items, "stock")["1d"]?.map((peer) => peer.symbol)).toEqual(["AAPL"]);
  });
});
