import { describe, expect, it } from "vitest";
import { BINANCE_STREAM_OPEN_MS, binanceStreamWanted } from "./stream";

describe("binance kline stream", () => {
  it("tries the stream while candles are still loading", () => {
    expect(binanceStreamWanted([])).toBe(true);
    expect(binanceStreamWanted([undefined, undefined])).toBe(true);
  });

  it("keeps the stream when a series came from Binance", () => {
    expect(binanceStreamWanted(["Binance", undefined])).toBe(true);
    expect(binanceStreamWanted(["OKX", "Binance"])).toBe(true);
  });

  it("skips the stream after a fallback venue won", () => {
    expect(binanceStreamWanted(["OKX"])).toBe(false);
    expect(binanceStreamWanted(["Gate.io", undefined, "Kraken"])).toBe(false);
    expect(binanceStreamWanted(["Yahoo Finance · 腾讯补齐"])).toBe(false);
  });

  it("bounds a socket that never opens", () => {
    expect(BINANCE_STREAM_OPEN_MS).toBeLessThan(8_000);
    expect(BINANCE_STREAM_OPEN_MS).toBeGreaterThan(0);
  });
});
