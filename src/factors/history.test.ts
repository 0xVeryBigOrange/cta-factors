import { describe, expect, it } from "vitest";
import type { Candle } from "../types";
import { FACTORS } from "./catalog";
import { factorHistory } from "./history";

function hourly(count: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const close = 100 + i * 0.35;
    out.push({
      time: Date.UTC(2026, 0, 1) + i * 3_600_000,
      open: close - 0.1,
      high: close + 0.4,
      low: close - 0.4,
      close,
      volume: 1_000 + i,
    });
  }
  return out;
}

describe("factor history cache", () => {
  const candles = hourly(80);
  const funding = FACTORS.find((factor) => factor.id === "funding");
  const points = candles.map((candle, index) => ({
    time: candle.time,
    rate: index > 50 ? 0.0006 : 0.0001,
  }));

  it("rescores a derivatives factor after funding arrives for the same candles", () => {
    expect(funding).toBeTruthy();
    const before = factorHistory(candles, funding!, { timeframe: "1h", symbol: "BTC", derivatives: null });
    expect(before.samples).toBe(0);

    const after = factorHistory(candles, funding!, {
      timeframe: "1h",
      symbol: "BTC",
      derivatives: { funding: points, oi: [], lsr: [], basis: null },
    });
    expect(after.samples).toBeGreaterThanOrEqual(8);
    expect(after.ic).not.toBeNull();
  });

  it("rescores again when an earlier funding page is prepended", () => {
    const short = points.slice(-12);
    const first = factorHistory(candles, funding!, {
      timeframe: "1h",
      symbol: "ETH",
      derivatives: { funding: short, oi: [], lsr: [], basis: null },
    });
    const filled = factorHistory(candles, funding!, {
      timeframe: "1h",
      symbol: "ETH",
      derivatives: { funding: points, oi: [], lsr: [], basis: null },
    });
    expect(filled.samples).toBeGreaterThan(first.samples);
  });
});
