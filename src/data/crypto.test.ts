import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./http", async () => {
  const actual = await vi.importActual<typeof import("./http")>("./http");
  return {
    ...actual,
    fetchJson: (url: string, options: Parameters<typeof actual.fetchJson>[1]) =>
      actual.fetchJson(url, { ...options, timeoutMs: options.timeoutMs ?? 40 }),
  };
});

import { clearCryptoCooldown, coinGeckoDailyCandles, fetchCryptoCandles, fetchCryptoQuote } from "./crypto";
import { gates, HttpError } from "./http";

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  clearCryptoCooldown();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function hourly(count: number): unknown[][] {
  const start = Date.UTC(2024, 0, 1);
  return Array.from({ length: count }, (_, index) => [start + index * 3_600_000, "100", "110", "90", "105", "12"]);
}

describe("crypto source fallback", () => {
  it("uses the first source that returns a long enough series", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      seen.push(String(url));
      return Promise.resolve(json(hourly(240)));
    });
    const bundle = await fetchCryptoCandles("BTC", "1h");
    expect(bundle.source).toBe("Binance");
    expect(bundle.candles).toHaveLength(240);
    expect(seen.some((url) => url.includes("okx.com"))).toBe(false);
  });

  it("skips a source that hangs and keeps the next long series", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) {
        return new Promise((_resolve, reject) => {
          const fail = () => reject(new DOMException("Aborted", "AbortError"));
          if (init?.signal?.aborted) {
            fail();
            return;
          }
          init?.signal?.addEventListener("abort", fail, { once: true });
        });
      }
      if (href.includes("okx.com")) return Promise.resolve(json({ code: "0", data: hourly(240) }));
      return Promise.resolve(json([]));
    });
    const started = Date.now();
    const bundle = await fetchCryptoCandles("ETH", "1h");
    expect(bundle.source).toBe("OKX");
    expect(bundle.candles).toHaveLength(240);
    expect(bundle.candles[0].time).toBe(Date.UTC(2024, 0, 1));
    expect(seen.some((url) => url.includes("gateio"))).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("stops walking sources when the caller aborts", async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      seen.push(String(url));
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        setTimeout(() => controller.abort(), 15);
      });
    });
    await expect(fetchCryptoCandles("SOL", "1h", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(seen.some((url) => url.includes("okx.com"))).toBe(false);
  });

  it("treats a Binance 451 as down and keeps the next long series", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({ msg: "restricted" }, 451));
      if (href.includes("okx.com")) return Promise.resolve(json({ code: "0", data: hourly(240) }));
      return Promise.resolve(json([]));
    });
    const started = Date.now();
    const bundle = await fetchCryptoCandles("BTC", "1h");
    expect(bundle.source).toBe("OKX");
    expect(bundle.candles).toHaveLength(240);
    expect(seen.filter((url) => url.includes("binance"))).toHaveLength(1);
    expect(seen.some((url) => url.includes("coingecko"))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("does not send a queued request after Binance has already returned 451", async () => {
    let binanceCalls = 0;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("binance")) {
        binanceCalls += 1;
        return Promise.resolve(json({}, 451));
      }
      if (href.includes("okx.com")) return Promise.resolve(json({ code: "0", data: hourly(240) }));
      return Promise.resolve(json([]));
    });
    const [first, second] = await Promise.all([fetchCryptoCandles("BTC", "1h"), fetchCryptoCandles("ETH", "1h")]);
    expect(first.source).toBe("OKX");
    expect(second.source).toBe("OKX");
    expect(binanceCalls).toBe(1);
  });

  it("does not ask CoinGecko again after one 429", async () => {
    let geckoCalls = 0;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("coingecko")) {
        geckoCalls += 1;
        return Promise.resolve(json({ status: { error_code: 429 } }, 429));
      }
      return Promise.resolve(json({}, 451));
    });
    const error = await fetchCryptoCandles("BTC", "1d").then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect(geckoCalls).toBe(1);
  });
});

describe("crypto quote fallback", () => {
  it("reads the 24h move from OKX when Binance is geo-blocked", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("okx.com")) {
        return Promise.resolve(json({ code: "0", data: [{ last: "105", open24h: "100" }] }));
      }
      return Promise.resolve(json([]));
    });
    const quote = await fetchCryptoQuote("BTC");
    expect(quote?.source).toBe("OKX");
    expect(quote?.price).toBe(105);
    expect(quote?.changePercent).toBeCloseTo(5);
    expect(seen.some((url) => url.includes("gateio"))).toBe(false);
  });

  it("uses Gate after both Binance and OKX are down", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance") || href.includes("okx.com")) return Promise.resolve(json({}, 451));
      if (href.includes("gateio")) return Promise.resolve(json([{ last: "20", change_percentage: "-1.5" }]));
      return Promise.resolve(json([]));
    });
    const quote = await fetchCryptoQuote("ETH");
    expect(quote).toMatchObject({ price: 20, changePercent: -1.5, source: "Gate.io" });
    expect(seen.some((url) => url.includes("bitget") || url.includes("coinbase") || url.includes("coingecko"))).toBe(false);
  });

  it("turns Bitget's change ratio into a percent after Gate is down", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance") || href.includes("okx.com") || href.includes("gateio")) return Promise.resolve(json({}, 451));
      if (href.includes("bitget")) {
        return Promise.resolve(json({ code: "00000", data: [{ lastPr: "47384.46", open: "1", change24h: "-0.04381" }] }));
      }
      return Promise.resolve(json([]));
    });
    const quote = await fetchCryptoQuote("BTC");
    expect(quote).toMatchObject({ price: 47384.46, source: "Bitget" });
    expect(quote?.changePercent).toBeCloseTo(-4.381);
    expect(seen.some((url) => url.includes("coinbase") || url.includes("coingecko") || url.includes("kraken"))).toBe(false);
  });

  it("uses the Bitget 24h open when the change ratio is blank", async () => {
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("binance") || href.includes("okx.com") || href.includes("gateio")) return Promise.resolve(json({}, 451));
      if (href.includes("bitget")) return Promise.resolve(json({ code: "00000", data: [{ lastPr: "110", open: "100", change24h: "" }] }));
      return Promise.resolve(json([]));
    });
    const quote = await fetchCryptoQuote("ETH");
    expect(quote).toMatchObject({ price: 110, changePercent: 10, source: "Bitget" });
  });

  it("keeps trying Bitget for the next symbol after a 400 for a missing pair", async () => {
    const bitget: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("binance") || href.includes("okx.com") || href.includes("gateio")) return Promise.resolve(json({}, 451));
      if (href.includes("bitget")) {
        bitget.push(href);
        if (href.includes("NOTACOIN")) return Promise.resolve(json({ code: "40034", msg: "missing" }, 400));
        return Promise.resolve(json({ code: "00000", data: [{ lastPr: "3", change24h: "0.01" }] }));
      }
      if (href.includes("coinbase")) return Promise.resolve(json({ message: "NotFound" }, 404));
      return Promise.resolve(json({}));
    });
    expect(await fetchCryptoQuote("NOTACOIN")).toBeNull();
    const quote = await fetchCryptoQuote("SOL");
    expect(quote).toMatchObject({ price: 3, changePercent: 1, source: "Bitget" });
    expect(bitget).toHaveLength(2);
  });

  it("uses Coinbase 24h stats when Bitget is down", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance") || href.includes("okx.com") || href.includes("gateio") || href.includes("bitget")) {
        return Promise.resolve(json({}, 451));
      }
      if (href.includes("coinbase")) return Promise.resolve(json({ last: "90", open: "100" }));
      return Promise.resolve(json([]));
    });
    const quote = await fetchCryptoQuote("SOL");
    expect(quote).toMatchObject({ price: 90, changePercent: -10, source: "Coinbase" });
    expect(seen.some((url) => url.includes("kraken") || url.includes("coingecko"))).toBe(false);
  });

  it("reads CoinGecko's 24h change and does not ask Kraken", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("coingecko")) return Promise.resolve(json({ bitcoin: { usd: 47296, usd_24h_change: -4.677 } }));
      return Promise.resolve(json({}, 451));
    });
    const quote = await fetchCryptoQuote("BTC");
    expect(quote).toMatchObject({ price: 47296, source: "CoinGecko" });
    expect(quote?.changePercent).toBeCloseTo(-4.677);
    expect(seen.some((url) => url.includes("kraken"))).toBe(false);
    expect(seen.some((url) => url.includes("simple/price"))).toBe(true);
  });

  it("skips Binance for the quote once klines have cooled it", async () => {
    let binanceQuotes = 0;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("binance") && href.includes("klines")) return Promise.resolve(json({}, 451));
      if (href.includes("binance") && href.includes("ticker")) {
        binanceQuotes += 1;
        return Promise.resolve(json({}, 451));
      }
      if (href.includes("okx.com") && href.includes("candles")) return Promise.resolve(json({ code: "0", data: hourly(240) }));
      if (href.includes("okx.com") && href.includes("ticker")) {
        return Promise.resolve(json({ code: "0", data: [{ last: "110", open24h: "100" }] }));
      }
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("SOL", "1h");
    expect(bundle.source).toBe("OKX");
    const quote = await fetchCryptoQuote("SOL");
    expect(quote?.source).toBe("OKX");
    expect(quote?.changePercent).toBeCloseTo(10);
    expect(binanceQuotes).toBe(0);
  });
});

function dailyChart(days: number, trailing = false): { prices: number[][]; total_volumes: number[][] } {
  const start = Date.UTC(2024, 0, 1);
  const prices: number[][] = [];
  const total_volumes: number[][] = [];
  for (let i = 0; i < days; i++) {
    const time = start + i * 86_400_000;
    prices.push([time, 100 + i]);
    total_volumes.push([time, 1_000 + i]);
  }
  if (trailing) {
    const time = start + (days - 1) * 86_400_000 + 2 * 3_600_000;
    prices.push([time, 50]);
    total_volumes.push([time, 9_999]);
  }
  return { prices, total_volumes };
}

describe("UTC session bars", () => {
  function stepped(count: number, step: number): unknown[][] {
    const start = Date.UTC(2024, 0, 1);
    return Array.from({ length: count }, (_, index) => [String(start + index * step), "100", "110", "90", "105", "12"]);
  }

  it("asks OKX for UTC-open daily and weekly bars, and leaves the hourly bar alone", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("bar=1Dutc")) return Promise.resolve(json({ code: "0", data: stepped(250, 86_400_000) }));
      if (href.includes("bar=1Wutc")) return Promise.resolve(json({ code: "0", data: stepped(250, 7 * 86_400_000) }));
      if (href.includes("bar=1H")) return Promise.resolve(json({ code: "0", data: hourly(240) }));
      return Promise.resolve(json([]));
    });

    const daily = await fetchCryptoCandles("BTC", "1d");
    const weekly = await fetchCryptoCandles("ETH", "1w");
    const hour = await fetchCryptoCandles("SOL", "1h");
    const okx = seen.filter((url) => url.includes("okx.com"));

    expect(daily.source).toBe("OKX");
    expect(weekly.source).toBe("OKX");
    expect(hour.source).toBe("OKX");
    expect(okx.some((url) => url.includes("bar=1Dutc"))).toBe(true);
    expect(okx.some((url) => url.includes("bar=1Wutc"))).toBe(true);
    expect(okx.some((url) => url.includes("bar=1H&"))).toBe(true);
    expect(okx.some((url) => url.includes("bar=1D&") || url.includes("bar=1W&"))).toBe(false);
  });

  it("rebuilds Kraken weekly bars on Monday from daily OHLC", async () => {
    const seen: string[] = [];
    const monday = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("kraken.com")) {
        const rows = Array.from({ length: 21 * 7 }, (_, index) => {
          const time = Math.floor((monday + index * 86_400_000) / 1000);
          const price = 100 + index;
          return [time, String(price), String(price + 1), String(price - 1), String(price), "0", "12", 1];
        });
        return Promise.resolve(json({ error: [], result: { XETHZUSD: rows, last: rows.at(-1)?.[0] } }));
      }
      return Promise.resolve(json([]));
    });

    const weekly = await fetchCryptoCandles("ETH", "1w");
    const daily = await fetchCryptoCandles("ETH", "1d");
    const kraken = seen.filter((url) => url.includes("kraken.com"));

    expect(weekly.source).toBe("Kraken");
    expect(weekly.candles).toHaveLength(21);
    expect(weekly.candles[0].time).toBe(monday);
    expect(weekly.candles[0].open).toBe(100);
    expect(weekly.candles[0].close).toBe(106);
    expect(weekly.candles[1].time - weekly.candles[0].time).toBe(7 * 86_400_000);
    expect(daily.source).toBe("Kraken");
    expect(daily.candles).toHaveLength(21 * 7);
    expect(daily.candles[0].time).toBe(monday);
    expect(kraken.some((url) => url.includes("interval=1440"))).toBe(true);
    expect(kraken.some((url) => url.includes("interval=10080"))).toBe(false);
    expect(kraken.some((url) => url.includes("pair=ETHUSDT"))).toBe(true);
    expect(kraken.some((url) => url.includes("pair=ETHUSD&"))).toBe(false);
  });

  it("falls back to the Kraken USD book when the USDT pair is missing", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("kraken.com") && href.includes("pair=TRXUSDT")) {
        return Promise.resolve(json({ error: ["EQuery:Unknown asset pair"] }));
      }
      if (href.includes("kraken.com") && href.includes("pair=TRXUSD&")) {
        const rows = Array.from({ length: 240 }, (_, index) => {
          const time = Math.floor((Date.UTC(2024, 0, 1) + index * 3_600_000) / 1000);
          return [time, "0.12", "0.13", "0.11", "0.125", "0.124", "80", 12];
        });
        return Promise.resolve(json({ error: [], result: { TRXUSD: rows, last: rows.at(-1)?.[0] } }));
      }
      return Promise.resolve(json([]));
    });

    const bundle = await fetchCryptoCandles("TRX", "1h");
    const kraken = seen.filter((url) => url.includes("kraken.com"));
    expect(bundle.source).toBe("Kraken");
    expect(bundle.candles).toHaveLength(240);
    expect(bundle.candles[0].close).toBe(0.125);
    expect(kraken.some((url) => url.includes("pair=TRXUSDT"))).toBe(true);
    expect(kraken.some((url) => url.includes("pair=TRXUSD&"))).toBe(true);
    expect(seen.some((url) => url.includes("coinbase.com") || url.includes("coingecko"))).toBe(false);
  });

  it("rebuilds Monday weeks from Kraken USD daily bars when USDT is missing", async () => {
    const monday = Date.UTC(2024, 0, 1);
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("kraken.com") && href.includes("pair=TRXUSDT")) {
        return Promise.resolve(json({ error: ["EQuery:Unknown asset pair"] }));
      }
      if (href.includes("kraken.com") && href.includes("pair=TRXUSD&")) {
        const rows = Array.from({ length: 21 * 7 }, (_, index) => {
          const time = Math.floor((monday + index * 86_400_000) / 1000);
          const price = 0.1 + index * 0.001;
          return [time, String(price), String(price + 0.001), String(price - 0.001), String(price), String(price), "12", 1];
        });
        return Promise.resolve(json({ error: [], result: { TRXUSD: rows, last: rows.at(-1)?.[0] } }));
      }
      if (href.includes("market_chart")) return Promise.resolve(json(dailyChart(10)));
      return Promise.resolve(json([]));
    });

    const weekly = await fetchCryptoCandles("TRX", "1w");
    expect(weekly.source).toBe("Kraken");
    expect(weekly.candles).toHaveLength(21);
    expect(weekly.candles[0].time).toBe(monday);
    expect(weekly.candles[1].time - weekly.candles[0].time).toBe(7 * 86_400_000);
    expect(seen.some((url) => url.includes("pair=TRXUSD&") && url.includes("interval=1440"))).toBe(true);
    expect(seen.some((url) => url.includes("interval=10080"))).toBe(false);
  });

  it("does not ask Kraken USD after a USDT pair error that is not a missing market", async () => {
    const seen: string[] = [];
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("kraken.com")) {
        return Promise.resolve(json({ error: ["EAPI:Rate limit exceeded"] }));
      }
      if (href.includes("coinbase.com") && href.includes("granularity=3600")) {
        const rows = Array.from({ length: 80 }, (_, index) => {
          const time = Math.floor((start + (79 - index) * 3_600_000) / 1000);
          return [time, 98, 102, 99, 100, 3];
        });
        return Promise.resolve(json(rows));
      }
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("ETH", "1h");
    expect(bundle.source).toBe("Coinbase");
    expect(seen.some((url) => url.includes("pair=ETHUSDT"))).toBe(true);
    expect(seen.some((url) => url.includes("pair=ETHUSD&"))).toBe(false);
  });

  it("cools Kraken after an HTTP 200 rate-limit body so the next symbol skips it", async () => {
    const kraken: string[] = [];
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("kraken.com")) {
        kraken.push(href);
        return Promise.resolve(json({ error: ["EAPI:Rate limit exceeded"] }));
      }
      if (href.includes("binance") || href.includes("okx.com") || href.includes("gateio") || href.includes("bitget.com")) {
        return Promise.resolve(json({}, 451));
      }
      if (href.includes("coinbase.com") && href.includes("granularity=3600")) {
        const rows = Array.from({ length: 80 }, (_, index) => {
          const time = Math.floor((start + (79 - index) * 3_600_000) / 1000);
          return [time, 98, 102, 99, 100, 3];
        });
        return Promise.resolve(json(rows));
      }
      return Promise.resolve(json([]));
    });

    const first = await fetchCryptoCandles("ETH", "1h");
    const second = await fetchCryptoCandles("SOL", "1h");
    expect(first.source).toBe("Coinbase");
    expect(second.source).toBe("Coinbase");
    expect(kraken).toHaveLength(1);
    expect(kraken[0]).toContain("pair=ETHUSDT");
  });

  it("still asks Kraken for the next symbol after a missing pair", async () => {
    const kraken: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("binance") || href.includes("okx.com") || href.includes("gateio") || href.includes("bitget.com")) {
        return Promise.resolve(json({}, 451));
      }
      if (href.includes("kraken.com")) {
        kraken.push(href);
        if (href.includes("pair=TRX")) return Promise.resolve(json({ error: ["EQuery:Unknown asset pair"] }));
        const rows = Array.from({ length: 80 }, (_, index) => {
          const time = Math.floor((Date.UTC(2024, 0, 1) + index * 3_600_000) / 1000);
          return [time, "100", "110", "90", "105", "0", "12", 1];
        });
        return Promise.resolve(json({ error: [], result: { XETHZUSD: rows, last: rows.at(-1)?.[0] } }));
      }
      return Promise.resolve(json([]));
    });

    await expect(fetchCryptoCandles("TRX", "1h")).rejects.toBeInstanceOf(Error);
    const next = await fetchCryptoCandles("ETH", "1h");
    expect(next.source).toBe("Kraken");
    expect(next.candles).toHaveLength(80);
    expect(kraken.some((url) => url.includes("pair=TRXUSDT"))).toBe(true);
    expect(kraken.some((url) => url.includes("pair=TRXUSD&"))).toBe(true);
    expect(kraken.some((url) => url.includes("pair=ETHUSDT"))).toBe(true);
  });

  it("asks Bitget for UTC-open daily and weekly bars when earlier venues are empty", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("bitget.com") && href.includes("granularity=1Dutc")) {
        return Promise.resolve(json({ code: "00000", data: stepped(250, 86_400_000) }));
      }
      if (href.includes("bitget.com") && href.includes("granularity=1Wutc")) {
        return Promise.resolve(json({ code: "00000", data: stepped(250, 7 * 86_400_000) }));
      }
      if (href.includes("okx.com")) return Promise.resolve(json({ code: "0", data: [] }));
      return Promise.resolve(json([]));
    });

    const daily = await fetchCryptoCandles("BTC", "1d");
    const weekly = await fetchCryptoCandles("ETH", "1w");
    const bitget = seen.filter((url) => url.includes("bitget.com"));

    expect(daily.source).toBe("Bitget");
    expect(weekly.source).toBe("Bitget");
    expect(bitget.some((url) => url.includes("granularity=1Dutc"))).toBe(true);
    expect(bitget.some((url) => url.includes("granularity=1Wutc"))).toBe(true);
    expect(bitget.some((url) => url.includes("granularity=1day") || url.includes("granularity=1week"))).toBe(false);
  });
});

describe("OKX earlier page", () => {
  function okxPage(fromIndex: number, count: number): unknown[][] {
    const start = Date.UTC(2024, 0, 1);
    const rows = Array.from({ length: count }, (_, index) => {
      const time = start + (fromIndex + index) * 3_600_000;
      return [String(time), "100", "110", "90", "105", "12"];
    });
    rows.reverse();
    return rows;
  }

  it("loads the earlier page when OKX fills the first 300 bars", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("okx.com")) {
        if (href.includes("after=")) return Promise.resolve(json({ code: "0", data: okxPage(0, 300) }));
        return Promise.resolve(json({ code: "0", data: okxPage(300, 300) }));
      }
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("BTC", "1h");
    const start = Date.UTC(2024, 0, 1);
    expect(bundle.source).toBe("OKX");
    expect(bundle.candles).toHaveLength(600);
    expect(bundle.candles[0].time).toBe(start);
    expect(bundle.candles[599].time).toBe(start + 599 * 3_600_000);
    expect(bundle.candles[1].time - bundle.candles[0].time).toBe(3_600_000);
    expect(seen.filter((url) => url.includes("okx.com"))).toHaveLength(2);
    expect(seen.some((url) => url.includes(`after=${start + 300 * 3_600_000}`))).toBe(true);
    expect(seen.some((url) => url.includes("gateio") || url.includes("coingecko"))).toBe(false);
  });

  it("keeps the newest OKX page when the earlier page is rate limited", async () => {
    const okx: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("okx.com")) {
        okx.push(href);
        if (href.includes("after=")) return Promise.resolve(json({}, 429));
        return Promise.resolve(json({ code: "0", data: okxPage(0, 300) }));
      }
      return Promise.resolve(json([]));
    });
    const first = await fetchCryptoCandles("BTC", "1h");
    expect(first.source).toBe("OKX");
    expect(first.candles).toHaveLength(300);
    const second = await fetchCryptoCandles("ETH", "1h");
    expect(second.source).toBe("OKX");
    expect(second.candles).toHaveLength(300);
    expect(okx.filter((url) => url.includes("after="))).toHaveLength(2);
    expect(okx.filter((url) => !url.includes("after="))).toHaveLength(2);
  });

  it("does not ask for an earlier page when OKX returns a short series", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("okx.com")) return Promise.resolve(json({ code: "0", data: hourly(240) }));
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("ETH", "1h");
    expect(bundle.source).toBe("OKX");
    expect(bundle.candles).toHaveLength(240);
    expect(seen.filter((url) => url.includes("okx.com"))).toHaveLength(1);
    expect(seen.some((url) => url.includes("after="))).toBe(false);
  });
});

describe("Bitget earlier pages", () => {
  const week = 7 * 86_400_000;
  const monday = Date.UTC(2024, 0, 1);

  function bitgetWeeks(fromIndex: number, count: number): unknown[][] {
    return Array.from({ length: count }, (_, index) => {
      const time = monday + (fromIndex + index) * week;
      return [String(time), "100", "110", "90", "105", "12"];
    });
  }

  function earlierVenuesDown(href: string): boolean {
    return href.includes("binance") || href.includes("okx.com") || href.includes("gateio");
  }

  it("loads earlier weekly pages until SMA200 and TSMOM250 have a sample", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("bitget.com") && href.includes("granularity=1Wutc")) {
        if (href.includes(`endTime=${monday + 100 * week}`)) {
          return Promise.resolve(json({ code: "00000", data: bitgetWeeks(0, 100) }));
        }
        if (href.includes(`endTime=${monday + 200 * week}`)) {
          return Promise.resolve(json({ code: "00000", data: bitgetWeeks(100, 100) }));
        }
        return Promise.resolve(json({ code: "00000", data: bitgetWeeks(200, 100) }));
      }
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("BTC", "1w");
    const bitget = seen.filter((url) => url.includes("bitget.com"));
    expect(bundle.source).toBe("Bitget");
    expect(bundle.candles).toHaveLength(300);
    expect(bundle.candles[0].time).toBe(monday);
    expect(bundle.candles[299].time).toBe(monday + 299 * week);
    expect(bundle.candles[1].time - bundle.candles[0].time).toBe(week);
    expect(bitget).toHaveLength(3);
    expect(bitget.some((url) => url.includes("endTime="))).toBe(true);
    expect(seen.some((url) => url.includes("kraken.com") || url.includes("coingecko"))).toBe(false);
  });

  it("keeps the newest Bitget weeks when an earlier page is rate limited", async () => {
    const bitget: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("bitget.com") && href.includes("granularity=1Wutc")) {
        bitget.push(href);
        if (href.includes("endTime=")) return Promise.resolve(json({}, 429));
        return Promise.resolve(json({ code: "00000", data: bitgetWeeks(200, 100) }));
      }
      return Promise.resolve(json([]));
    });
    const first = await fetchCryptoCandles("BTC", "1w");
    expect(first.source).toBe("Bitget");
    expect(first.candles).toHaveLength(100);
    // A short Bitget week still walks later venues. CoinGecko's 15s gate would
    // otherwise stall the next symbol even though Bitget itself is not cooled.
    gates.gecko.reset();
    const second = await fetchCryptoCandles("ETH", "1w");
    expect(second.source).toBe("Bitget");
    expect(second.candles).toHaveLength(100);
    expect(bitget.filter((url) => url.includes("endTime="))).toHaveLength(2);
    expect(bitget.filter((url) => !url.includes("endTime="))).toHaveLength(2);
  });

  it("does not ask Bitget for an earlier page when the first page is already long enough", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("binance")) return Promise.resolve(json({}, 451));
      if (href.includes("okx.com")) return Promise.resolve(json({ code: "0", data: [] }));
      if (href.includes("bitget.com")) return Promise.resolve(json({ code: "00000", data: hourly(240) }));
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("ETH", "1h");
    expect(bundle.source).toBe("Bitget");
    expect(bundle.candles).toHaveLength(240);
    expect(seen.filter((url) => url.includes("bitget.com"))).toHaveLength(1);
    expect(seen.some((url) => url.includes("endTime="))).toBe(false);
  });
});

describe("Coinbase rebuilt bars", () => {
  function earlierVenuesDown(href: string): boolean {
    return (
      href.includes("binance") ||
      href.includes("okx.com") ||
      href.includes("gateio") ||
      href.includes("bitget.com") ||
      href.includes("kraken.com")
    );
  }

  /** Coinbase rows are newest first: time, low, high, open, close, volume. */
  function coinbaseRows(count: number, stepSec: number, startMs: number): unknown[][] {
    return Array.from({ length: count }, (_, index) => {
      const time = Math.floor((startMs + (count - 1 - index) * stepSec * 1000) / 1000);
      const price = 100 + (count - 1 - index);
      return [time, price - 2, price + 2, price - 1, price, 3];
    });
  }

  it("rolls Coinbase 15m bars into 30m when earlier venues are empty", async () => {
    const seen: string[] = [];
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("coinbase.com") && href.includes("granularity=900")) {
        return Promise.resolve(json(coinbaseRows(80, 900, start)));
      }
      return Promise.resolve(json([]));
    });
    const half = await fetchCryptoCandles("BTC", "15m");
    const rebuilt = await fetchCryptoCandles("BTC", "30m");
    const coinbase = seen.filter((url) => url.includes("coinbase.com") && url.includes("/candles"));
    expect(half.source).toBe("Coinbase");
    expect(half.candles).toHaveLength(80);
    expect(rebuilt.source).toBe("Coinbase");
    expect(rebuilt.candles).toHaveLength(40);
    expect(rebuilt.candles[0].time).toBe(start);
    expect(rebuilt.candles[0].open).toBe(99);
    expect(rebuilt.candles[0].close).toBe(101);
    expect(rebuilt.candles[0].high).toBe(103);
    expect(rebuilt.candles[0].low).toBe(98);
    expect(rebuilt.candles[0].volume).toBe(6);
    expect(rebuilt.candles[1].time - rebuilt.candles[0].time).toBe(30 * 60_000);
    expect(coinbase).toHaveLength(1);
    expect(coinbase[0]).toContain("granularity=900");
    expect(seen.some((url) => url.includes("granularity=1800"))).toBe(false);
  });

  it("rolls Coinbase hourly bars into UTC 4h buckets", async () => {
    const seen: string[] = [];
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("coinbase.com") && href.includes("granularity=3600")) {
        return Promise.resolve(json(coinbaseRows(80, 3600, start)));
      }
      return Promise.resolve(json([]));
    });
    const hourlyBars = await fetchCryptoCandles("ETH", "1h");
    const rebuilt = await fetchCryptoCandles("ETH", "4h");
    expect(hourlyBars.source).toBe("Coinbase");
    expect(rebuilt.source).toBe("Coinbase");
    expect(rebuilt.candles).toHaveLength(20);
    expect(rebuilt.candles[0].time).toBe(start);
    expect(rebuilt.candles[0].open).toBe(99);
    expect(rebuilt.candles[0].close).toBe(103);
    expect(rebuilt.candles[1].time - rebuilt.candles[0].time).toBe(4 * 3_600_000);
    expect(seen.filter((url) => url.includes("granularity=3600"))).toHaveLength(1);
    expect(seen.some((url) => url.includes("granularity=14400"))).toBe(false);
  });

  it("rolls Coinbase daily bars into Monday weeks", async () => {
    const seen: string[] = [];
    const monday = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("coinbase.com") && href.includes("granularity=86400")) {
        return Promise.resolve(json(coinbaseRows(21 * 7, 86_400, monday)));
      }
      if (href.includes("market_chart")) return Promise.resolve(json(dailyChart(10)));
      return Promise.resolve(json([]));
    });
    const daily = await fetchCryptoCandles("SOL", "1d");
    const weekly = await fetchCryptoCandles("SOL", "1w");
    expect(daily.source).toBe("Coinbase");
    expect(daily.candles).toHaveLength(21 * 7);
    expect(weekly.source).toBe("Coinbase");
    expect(weekly.candles).toHaveLength(21);
    expect(weekly.candles[0].time).toBe(monday);
    expect(weekly.candles[0].open).toBe(99);
    expect(weekly.candles[0].close).toBe(106);
    expect(weekly.candles[1].time - weekly.candles[0].time).toBe(7 * 86_400_000);
    expect(seen.filter((url) => url.includes("granularity=86400"))).toHaveLength(1);
    expect(seen.some((url) => url.includes("granularity=604800"))).toBe(false);
  });

  it("shares one in-flight Coinbase request when 15m and 30m load together", async () => {
    let coinbaseCalls = 0;
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("coinbase.com") && href.includes("granularity=900")) {
        coinbaseCalls += 1;
        return new Promise((resolve) => {
          setTimeout(() => resolve(json(coinbaseRows(80, 900, start))), 30);
        });
      }
      return Promise.resolve(json([]));
    });
    const [half, rebuilt] = await Promise.all([fetchCryptoCandles("BTC", "15m"), fetchCryptoCandles("BTC", "30m")]);
    expect(half.source).toBe("Coinbase");
    expect(rebuilt.source).toBe("Coinbase");
    expect(half.candles).toHaveLength(80);
    expect(rebuilt.candles).toHaveLength(40);
    expect(rebuilt.candles[0].time).toBe(start);
    expect(coinbaseCalls).toBe(1);
  });

  it("retries Coinbase candles after a failed request instead of reusing it", async () => {
    let calls = 0;
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (earlierVenuesDown(href)) return Promise.resolve(json([]));
      if (href.includes("coinbase.com") && href.includes("/candles")) {
        calls += 1;
        if (calls === 1) return Promise.resolve(json({ message: "NotFound" }, 404));
        return Promise.resolve(json(coinbaseRows(80, 900, start)));
      }
      return Promise.resolve(json([]));
    });
    await expect(fetchCryptoCandles("BTC", "15m")).rejects.toBeInstanceOf(HttpError);
    const bundle = await fetchCryptoCandles("BTC", "15m");
    expect(bundle.source).toBe("Coinbase");
    expect(bundle.candles).toHaveLength(80);
    expect(calls).toBe(2);
  });

  it("keeps a longer CoinGecko week when Coinbase can only rebuild about 50 weeks", async () => {
    const monday = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (earlierVenuesDown(href)) return Promise.resolve(json({}, 451));
      if (href.includes("coinbase.com") && href.includes("granularity=86400")) {
        return Promise.resolve(json(coinbaseRows(40 * 7, 86_400, monday)));
      }
      if (href.includes("market_chart")) return Promise.resolve(json(dailyChart(60 * 7)));
      return Promise.resolve(json([]));
    });
    const weekly = await fetchCryptoCandles("BTC", "1w");
    expect(weekly.source).toBe("CoinGecko");
    expect(weekly.candles).toHaveLength(60);
    expect(weekly.candles[0].time).toBe(monday);
  });
});

describe("CoinGecko daily fallback", () => {
  it("folds the trailing intraday print into the same UTC day", () => {
    const candles = coinGeckoDailyCandles(dailyChart(3, true).prices, dailyChart(3, true).total_volumes);
    expect(candles).toHaveLength(3);
    expect(candles[2].time).toBe(Date.UTC(2024, 0, 3));
    expect(candles[2].open).toBe(102);
    expect(candles[2].close).toBe(50);
    expect(candles[2].high).toBe(102);
    expect(candles[2].low).toBe(50);
    expect(candles[2].volume).toBe(9_999);
  });

  it("uses the daily market chart for 1d instead of 4-day OHLC", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("market_chart")) return Promise.resolve(json(dailyChart(30, true)));
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("BTC", "1d");
    expect(bundle.source).toBe("CoinGecko");
    expect(bundle.candles).toHaveLength(30);
    expect(bundle.candles[0].time).toBe(Date.UTC(2024, 0, 1));
    expect(bundle.candles[29].close).toBe(50);
    expect(bundle.candles[29].volume).toBe(9_999);
    expect(bundle.candles[29].time - bundle.candles[28].time).toBe(86_400_000);
    expect(seen.some((url) => url.includes("ohlc"))).toBe(false);
    expect(seen.some((url) => url.includes("interval=daily"))).toBe(true);
  });

  it("keeps 4h on the 30-day OHLC endpoint", async () => {
    const seen: string[] = [];
    const start = Date.UTC(2024, 0, 1);
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("/ohlc")) {
        const rows = Array.from({ length: 24 }, (_, index) => {
          const price = 100 + index;
          return [start + index * 4 * 3_600_000, price, price + 1, price - 1, price];
        });
        return Promise.resolve(json(rows));
      }
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("ETH", "4h");
    expect(bundle.source).toBe("CoinGecko");
    expect(bundle.candles).toHaveLength(24);
    expect(bundle.candles[0].volume).toBe(0);
    expect(seen.some((url) => url.includes("days=30"))).toBe(true);
    expect(seen.some((url) => url.includes("market_chart"))).toBe(false);
  });

  it("fetches the daily chart once and reuses it for the week", async () => {
    let charts = 0;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("market_chart")) {
        charts += 1;
        return Promise.resolve(json(dailyChart(21 * 7)));
      }
      return Promise.resolve(json([]));
    });
    const daily = await fetchCryptoCandles("BTC", "1d");
    const weekly = await fetchCryptoCandles("BTC", "1w");
    expect(charts).toBe(1);
    expect(daily.source).toBe("CoinGecko");
    expect(weekly.source).toBe("CoinGecko");
    expect(daily.candles).toHaveLength(21 * 7);
    expect(weekly.candles).toHaveLength(21);
    expect(weekly.candles[0].time).toBe(Date.UTC(2024, 0, 1));
  });

  it("keeps the cached daily chart when a later CoinGecko call is rate limited", async () => {
    let charts = 0;
    let ohlc = 0;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("market_chart")) {
        charts += 1;
        return Promise.resolve(json(dailyChart(40)));
      }
      if (href.includes("/ohlc")) {
        ohlc += 1;
        return Promise.resolve(json({ status: { error_code: 429 } }, 429));
      }
      return Promise.resolve(json({}, 451));
    });
    const first = await fetchCryptoCandles("BTC", "1d");
    expect(first.candles).toHaveLength(40);
    gates.gecko.reset();
    await expect(fetchCryptoCandles("ETH", "4h")).rejects.toBeInstanceOf(HttpError);
    expect(ohlc).toBe(1);
    const started = Date.now();
    const again = await fetchCryptoCandles("BTC", "1d");
    await expect(fetchCryptoCandles("ETH", "1d")).rejects.toBeInstanceOf(HttpError);
    expect(again.source).toBe("CoinGecko");
    expect(again.candles).toHaveLength(40);
    expect(charts).toBe(1);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("reuses a CoinGecko quote for the same coin", async () => {
    let quotes = 0;
    vi.stubGlobal("fetch", (url: string) => {
      if (String(url).includes("coingecko")) {
        quotes += 1;
        return Promise.resolve(json({ bitcoin: { usd: 47296, usd_24h_change: -4.677 } }));
      }
      return Promise.resolve(json({}, 451));
    });
    const first = await fetchCryptoQuote("BTC");
    const second = await fetchCryptoQuote("BTC");
    expect(first).toMatchObject({ price: 47296, source: "CoinGecko" });
    expect(second?.changePercent).toBeCloseTo(-4.677);
    expect(quotes).toBe(1);
  });

  it("builds Monday weekly bars from the daily chart", async () => {
    vi.stubGlobal("fetch", (url: string) => {
      if (String(url).includes("market_chart")) return Promise.resolve(json(dailyChart(21 * 7)));
      return Promise.resolve(json([]));
    });
    const bundle = await fetchCryptoCandles("SOL", "1w");
    expect(bundle.source).toBe("CoinGecko");
    expect(bundle.candles).toHaveLength(21);
    expect(bundle.candles[0].time).toBe(Date.UTC(2024, 0, 1));
    expect(bundle.candles[0].open).toBe(100);
    expect(bundle.candles[0].close).toBe(106);
    expect(bundle.candles[1].time - bundle.candles[0].time).toBe(7 * 86_400_000);
  });
});
