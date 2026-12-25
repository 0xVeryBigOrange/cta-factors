import { afterEach, describe, expect, it, vi } from "vitest";
import { clearEquityFileCache, equityPublishKey, loadEquityFile, parseYahooChart, rowsToCandles } from "./equities";

afterEach(() => {
  clearEquityFileCache();
  vi.unstubAllGlobals();
});

describe("yahoo candles", () => {
  it("repairs a published series that still has the close print and a split week", () => {
    const candles = rowsToCandles(
      [
        [Date.parse("2026-11-23T05:00:00Z"), 724.33, 727.98, 712.14, 718.78, 152_627_000],
        [Date.parse("2026-11-25T20:29:56Z"), 703.2, 718.43, 695.45, 715.57, 57_286_999],
      ],
      "1w",
    );
    expect(candles).toHaveLength(1);
    expect(candles[0].time).toBe(Date.parse("2026-11-23T05:00:00Z"));
    expect(candles[0].close).toBeCloseTo(715.57);
    expect(candles[0].low).toBeCloseTo(695.45);
    expect(candles[0].volume).toBe(152_627_000 + 57_286_999);
  });

  it("folds a published 13:00 early-close auction back into the last cash bar", () => {
    const candles = rowsToCandles(
      [
        [Date.parse("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.2, 345.74, 1_212_784],
        [Date.parse("2026-12-24T18:00:00Z"), 345.67, 345.78, 345.6, 345.6, 4_021_394],
      ],
      "5m",
    );
    expect(candles).toHaveLength(1);
    expect(candles[0].time).toBe(Date.parse("2026-12-24T17:55:00Z"));
    expect(candles[0].close).toBeCloseTo(345.6);
    expect(candles[0].volume).toBe(1_212_784 + 4_021_394);
  });

  it("fills a null daily close from the chart price", () => {
    const parsed = parseYahooChart(
      {
        chart: {
          result: [
            {
              timestamp: [Date.parse("2026-11-25T14:30:00Z") / 1000],
              indicators: { quote: [{ open: [703.2], high: [718.43], low: [695.45], close: [null], volume: [72_380_475] }] },
              meta: { regularMarketPrice: 716.7, shortName: "SPY" },
            },
          ],
        },
      },
      "1d",
    );
    expect(parsed.name).toBe("SPY");
    expect(parsed.candles).toHaveLength(1);
    expect(parsed.candles[0].close).toBeCloseTo(716.7);
    expect(parsed.candles[0].time).toBe(Date.parse("2026-11-25T14:30:00Z"));
  });
});

describe("published equity identity", () => {
  const file = {
    symbol: "AAPL",
    source: "yahoo" as const,
    fetchedAt: 10,
    price: 100,
    series: { "1d": [[1, 1, 1, 1, 100, 5]] },
  };

  it("stays put when the same file is read again", () => {
    expect(equityPublishKey(file)).toBe(equityPublishKey({ ...file, series: { "1d": [[1, 1, 1, 1, 100, 5]] } }));
  });

  it("changes when the last close or the publish time changes", () => {
    expect(equityPublishKey({ ...file, series: { "1d": [[1, 1, 1, 1, 101, 5]] } })).not.toBe(equityPublishKey(file));
    expect(equityPublishKey({ ...file, fetchedAt: 11 })).not.toBe(equityPublishKey(file));
  });
});

describe("equity file recheck", () => {
  it("revalidates and keeps the previous copy when the recheck fails", async () => {
    vi.stubGlobal("document", { baseURI: "https://example.test/cta-factors/" });
    const body = { symbol: "AAPL", source: "yahoo", fetchedAt: 10, series: { "1d": [[1, 1, 1, 1, 1, 1]] } };
    let calls = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      calls += 1;
      expect(init?.cache).toBe("no-cache");
      if (calls === 1) return new Response(JSON.stringify(body), { status: 200 });
      return new Response("no", { status: 500 });
    });
    const first = await loadEquityFile("AAPL");
    expect(first?.fetchedAt).toBe(10);
    expect(await loadEquityFile("AAPL")).toBe(first);
    expect(calls).toBe(1);
    const again = await loadEquityFile("AAPL", true);
    expect(again?.fetchedAt).toBe(10);
    expect(calls).toBe(2);
  });
});
