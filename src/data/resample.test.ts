import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resample, resampleUsCashSession } from "./resample";
import {
  clearTencentCodeCache,
  equityQuoteIds,
  fetchTencentQuotes,
  parseTencentKlines,
  parseTencentQuote,
  parseTencentUsMinutes,
  resolveTencentCode,
  symbolForTencentQuote,
  tencentQuoteCode,
} from "./tencent";
import { gates } from "./http";
import type { Candle } from "../types";

function hour(time: number, close: number, volume = 10): Candle {
  return { time, open: close - 1, high: close + 1, low: close - 2, close, volume };
}

describe("resample", () => {
  it("rolls four hourly bars into one 4h bar", () => {
    const bars = [0, 1, 2, 3].map((i) => ({
      time: Date.UTC(2024, 0, 1, i),
      open: 10 + i,
      high: 12 + i,
      low: 9,
      close: 11 + i,
      volume: 5,
    }));
    const out = resample(bars, 4 * 60 * 60_000);
    expect(out).toHaveLength(1);
    expect(out[0].open).toBe(10);
    expect(out[0].close).toBe(14);
    expect(out[0].high).toBe(15);
    expect(out[0].low).toBe(9);
    expect(out[0].volume).toBe(20);
  });

  it("anchors weekly buckets to Monday when asked", () => {
    const monday = Date.UTC(2024, 0, 1);
    const bars = [0, 6, 7].map((day) => ({
      time: monday + day * 86_400_000,
      open: 10 + day,
      high: 10 + day,
      low: 10 + day,
      close: 10 + day,
      volume: 1,
    }));
    const out = resample(bars, 7 * 86_400_000, 4 * 86_400_000);
    expect(out.map((bar) => bar.time)).toEqual([monday, monday + 7 * 86_400_000]);
    expect(out[0].open).toBe(10);
    expect(out[0].close).toBe(16);
    expect(out[1].open).toBe(17);
  });
});

describe("US cash-session 4h bars", () => {
  it("keeps a winter session as two bars instead of a one-hour UTC fragment", () => {
    const day = [
      hour(Date.UTC(2026, 0, 14, 14, 30), 100),
      hour(Date.UTC(2026, 0, 14, 15, 30), 101),
      hour(Date.UTC(2026, 0, 14, 16, 30), 102),
      hour(Date.UTC(2026, 0, 14, 17, 30), 103),
      hour(Date.UTC(2026, 0, 14, 18, 30), 104),
      hour(Date.UTC(2026, 0, 14, 19, 30), 105),
      hour(Date.UTC(2026, 0, 14, 20, 30), 110),
    ];
    expect(resample(day, 4 * 60 * 60_000)).toHaveLength(3);
    const out = resampleUsCashSession(day);
    expect(out.map((bar) => bar.time)).toEqual([
      Date.UTC(2026, 0, 14, 14, 30),
      Date.UTC(2026, 0, 14, 18, 30),
    ]);
    expect(out[0].open).toBe(99);
    expect(out[0].close).toBe(103);
    expect(out[0].high).toBe(104);
    expect(out[0].low).toBe(98);
    expect(out[0].volume).toBe(40);
    expect(out[1].open).toBe(103);
    expect(out[1].close).toBe(110);
    expect(out[1].high).toBe(111);
    expect(out[1].volume).toBe(30);
  });

  it("uses the same New York blocks after the clocks change", () => {
    const day = [
      hour(Date.UTC(2026, 6, 15, 13, 30), 200),
      hour(Date.UTC(2026, 6, 15, 14, 30), 201),
      hour(Date.UTC(2026, 6, 15, 15, 30), 202),
      hour(Date.UTC(2026, 6, 15, 16, 30), 203),
      hour(Date.UTC(2026, 6, 15, 17, 30), 204),
      hour(Date.UTC(2026, 6, 15, 18, 30), 205),
      hour(Date.UTC(2026, 6, 15, 19, 30), 206),
    ];
    const out = resampleUsCashSession(day);
    expect(out.map((bar) => bar.time)).toEqual([
      Date.UTC(2026, 6, 15, 13, 30),
      Date.UTC(2026, 6, 15, 17, 30),
    ]);
    expect(out[0].close).toBe(203);
    expect(out[1].open).toBe(203);
    expect(out[1].close).toBe(206);
    expect(resample(day, 4 * 60 * 60_000).map((bar) => bar.close)).not.toEqual(out.map((bar) => bar.close));
  });

  it("folds a 13:00 early-close print into the morning bar and drops extended hours", () => {
    const bars = [
      hour(Date.UTC(2026, 10, 27, 13, 0), 1, 50),
      hour(Date.UTC(2026, 10, 27, 14, 30), 358),
      hour(Date.UTC(2026, 10, 27, 15, 30), 357),
      hour(Date.UTC(2026, 10, 27, 16, 30), 358),
      hour(Date.UTC(2026, 10, 27, 18, 0), 359, 0),
      hour(Date.UTC(2026, 10, 27, 21, 0), 400, 9),
    ];
    const out = resampleUsCashSession(bars);
    expect(out).toHaveLength(1);
    expect(out[0].time).toBe(Date.UTC(2026, 10, 27, 14, 30));
    expect(out[0].open).toBe(357);
    expect(out[0].close).toBe(359);
    expect(out[0].volume).toBe(30);
    expect(out[0].high).toBe(360);
  });

  it("does not merge the afternoon block with the next morning", () => {
    const bars = [
      hour(Date.UTC(2026, 0, 14, 20, 30), 110),
      hour(Date.UTC(2026, 0, 15, 14, 30), 120),
    ];
    const out = resampleUsCashSession(bars);
    expect(out).toHaveLength(2);
    expect(out[0].close).toBe(110);
    expect(out[1].open).toBe(119);
    expect(out[1].time).toBe(Date.UTC(2026, 0, 15, 14, 30));
  });
});

describe("tencent parsers", () => {
  beforeEach(() => {
    clearTencentCodeCache();
    gates.tencent.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the US minute tape as New York minutes and cumulative volume", () => {
    expect(
      parseTencentUsMinutes(
        {
          data: {
            "usAAPL.OQ": { data: { date: "20261215", data: ["0930 331.93 329356", "1600 327.68 39990611", "bad"] } },
          },
        },
        "usAAPL.OQ",
      ),
    ).toEqual({
      date: "20261215",
      minutes: [
        { minute: 9 * 60 + 30, price: 331.93, volume: 329356 },
        { minute: 16 * 60, price: 327.68, volume: 39990611 },
      ],
    });
    expect(parseTencentUsMinutes({ data: { "usAAPL.OQ": { data: { date: "", data: ["0930 1 1"] } } } }, "usAAPL.OQ")).toBeNull();
  });

  it("strips the venue suffix the quote host rejects", () => {
    expect(tencentQuoteCode("usAAPL.OQ")).toBe("usAAPL");
    expect(tencentQuoteCode("usSPY.AM")).toBe("usSPY");
    expect(tencentQuoteCode("usJPM.N")).toBe("usJPM");
    expect(tencentQuoteCode("usXYZ.PS")).toBe("usXYZ");
    expect(tencentQuoteCode("usAAPL.oq")).toBe("usAAPL");
    expect(tencentQuoteCode("usBRK.B")).toBe("usBRK.B");
    expect(tencentQuoteCode("usBRK.B.N")).toBe("usBRK.B");
    expect(tencentQuoteCode("usAAPL")).toBe("usAAPL");
  });

  it("requests the ticker id and still reads the venue code from the body", async () => {
    let seen = "";
    vi.stubGlobal("fetch", (url: string) => {
      seen = String(url);
      return Promise.resolve(
        new Response(
          'v_usAAPL="200~苹果~AAPL.OQ~342.56~349.21~352.87~80692545~~~~~~~~~~~~~~~~~~~~~~~~~~2026-11-20 16:00:04~-6.65~-1.90~354.34~340.56~USD";',
          { status: 200, headers: { "content-type": "text/plain" } },
        ),
      );
    });
    const quotes = await fetchTencentQuotes(["usAAPL.OQ", "usAAPL"]);
    expect(seen).toContain("q=usAAPL");
    expect(seen).not.toContain("OQ");
    expect(quotes).toHaveLength(1);
    expect(quotes[0]?.code).toBe("AAPL.OQ");
    expect(quotes[0]?.price).toBeCloseTo(342.56);
  });

  it("does not treat an unmatched quote id as a price", () => {
    const quote = parseTencentQuote('v_pv_none_match="1";');
    expect(quote?.price).toBeUndefined();
    expect(quote?.code).toBe("PV_NONE_MATCH");
  });

  it("reads daily rows as open, close, high, low, volume", () => {
    const candles = parseTencentKlines(
      {
        code: 0,
        data: {
          "usAAPL.OQ": {
            day: [["2026-11-20", "352.87", "342.56", "354.34", "340.56", "80692545"]],
          },
        },
      },
      "usAAPL.OQ",
      "day",
    );
    expect(candles).toHaveLength(1);
    expect(candles[0].open).toBeCloseTo(352.87);
    expect(candles[0].close).toBeCloseTo(342.56);
    expect(candles[0].high).toBeCloseTo(354.34);
    expect(candles[0].low).toBeCloseTo(340.56);
    expect(candles[0].volume).toBe(80692545);
  });

  it("quotes a cached name that has no stored venue suffix", () => {
    expect(equityQuoteIds([
      { symbol: "AAPL", preset: "usAAPL.OQ" },
      { symbol: "SPY", preset: "usSPY.AM" },
      { symbol: "JPM" },
      { symbol: "BRK.B" },
      { symbol: "jpm" },
    ])).toEqual(["usAAPL", "usSPY", "usJPM", "usBRK.B"]);
    const symbols = ["AAPL", "JPM", "BRK.B", "GLD"];
    expect(symbolForTencentQuote("AAPL.OQ", symbols)).toBe("AAPL");
    expect(symbolForTencentQuote("JPM.N", symbols)).toBe("JPM");
    expect(symbolForTencentQuote("BRK.B.N", symbols)).toBe("BRK.B");
    expect(symbolForTencentQuote("GLD.AM", symbols)).toBe("GLD");
    expect(symbolForTencentQuote("usJPM", symbols)).toBe("JPM");
    expect(symbolForTencentQuote("PV_NONE_MATCH", symbols)).toBeUndefined();
  });

  it("reads the delayed quote fields used for last price", () => {
    const quote = parseTencentQuote(
      'v_usAAPL="200~苹果~AAPL.OQ~342.56~349.21~352.87~80692545~~~~~~~~~~~~~~~~~~~~~~~~~~2026-11-20 16:00:04~-6.65~-1.90~354.34~340.56~USD";',
    );
    expect(quote?.price).toBeCloseTo(342.56);
    expect(quote?.changePercent).toBeCloseTo(-1.9);
    expect(quote?.name).toBe("苹果");
  });

  it("retries a kline suffix after Tencent fails instead of caching a miss", async () => {
    const seen: string[] = [];
    let fail = true;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (fail) return Promise.resolve(new Response("down", { status: 503 }));
      const code = href.includes("usJPM.N") ? "usJPM.N" : "";
      if (!code) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: 0,
            data: { [code]: { day: [["2026-12-18", "100", "101", "102", "99", "1000"]] } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    expect(await resolveTencentCode("JPM", undefined)).toBeNull();
    expect(seen).toHaveLength(4);
    fail = false;
    expect(await resolveTencentCode("JPM", undefined)).toBe("usJPM.N");
    expect(seen.filter((url) => url.includes("usJPM.OQ"))).toHaveLength(2);
  });

  it("skips a one-bar stub from the wrong exchange suffix", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      const stub = [["2026-12-28", "310", "311", "312", "309", "1000"]];
      const history = [
        ["2026-12-24", "308", "311", "312", "307", "1000"],
        ["2026-12-26", "311", "310", "312", "309", "1000"],
        ["2026-12-28", "310", "311", "312", "309", "1000"],
      ];
      const code = href.includes("usJPM.N") ? "usJPM.N" : href.includes("usJPM.OQ") ? "usJPM.OQ" : "";
      const day = code === "usJPM.N" ? history : code === "usJPM.OQ" ? stub : [];
      return Promise.resolve(
        new Response(JSON.stringify({ code: 0, data: code ? { [code]: { day } } : {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    expect(await resolveTencentCode("JPM", undefined)).toBe("usJPM.N");
    expect(seen.some((url) => url.includes("usJPM.OQ"))).toBe(true);
    expect(seen.some((url) => url.includes("usJPM.N"))).toBe(true);
    expect(await resolveTencentCode("JPM", undefined)).toBe("usJPM.N");
  });

  it("remembers a suffix only after every candidate answered without bars", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      seen.push(String(url));
      return Promise.resolve(new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }));
    });
    expect(await resolveTencentCode("NOTATICKER", undefined)).toBeNull();
    expect(await resolveTencentCode("NOTATICKER", undefined)).toBeNull();
    expect(seen).toHaveLength(4);
  });

  it("stops resolving suffixes when the caller aborts the request", async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      seen.push(String(url));
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        controller.abort();
      });
    });
    await expect(resolveTencentCode("IBM", undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: 0,
            data: { "usIBM.N": { day: [["2026-12-18", "100", "101", "102", "99", "1000"]] } },
          }),
          { status: 200 },
        ),
      );
    });
    expect(await resolveTencentCode("IBM", undefined)).toBe("usIBM.N");
  });
});
