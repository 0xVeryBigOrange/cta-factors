import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDerivCooldown, fetchDerivatives } from "./derivatives";
import { gates } from "./http";

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  clearDerivCooldown();
  gates.gate.reset();
  gates.bitget.reset();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const STEP_SEC = 8 * 60 * 60;
const STEP_MS = STEP_SEC * 1000;

function gateFundingPage(newestSec: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    r: "0.0001",
    t: newestSec - index * STEP_SEC,
  }));
}

function bitgetFundingPage(page: number, count: number) {
  const newest = Date.UTC(2026, 11, 16) - page * 100 * STEP_MS;
  return {
    code: "00000",
    data: Array.from({ length: count }, (_, index) => ({
      fundingRate: "0.0001",
      fundingTime: String(newest - index * STEP_MS),
    })),
  };
}

describe("funding history pages", () => {
  it("follows Gate back until the weekly momentum window is covered", async () => {
    const fundingUrls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("contract_stats")) return Promise.resolve(json([{ time: 1_797_000_000, open_interest: "1", lsr_account: "1.1" }]));
      if (href.includes("tickers")) return Promise.resolve(json([{ mark_price: "100", index_price: "99" }]));
      if (href.includes("funding_rate")) {
        fundingUrls.push(href);
        const to = Number(new URL(href).searchParams.get("to"));
        const newest = Number.isFinite(to) && to > 0 ? to - STEP_SEC : 1_797_465_600;
        return Promise.resolve(json(gateFundingPage(newest, 90)));
      }
      return Promise.resolve(json([]));
    });

    const result = await fetchDerivatives("BTC");
    expect(result.source).toBe("Gate.io");
    expect(fundingUrls).toHaveLength(3);
    expect(fundingUrls[0]).not.toContain("to=");
    const cursor = Number(new URL(fundingUrls[1]).searchParams.get("to"));
    expect(cursor).toBe(1_797_465_600 - 89 * STEP_SEC);
    expect(String(cursor)).toHaveLength(10);
    expect(result.data.funding).toHaveLength(270);
    expect(result.data.funding[0].time).toBeLessThan(result.data.funding.at(-1)!.time);
    expect(result.data.funding.at(-1)!.time - result.data.funding[0].time).toBeGreaterThanOrEqual(86 * 24 * 60 * 60_000);
    expect(result.data.oi.length).toBeGreaterThan(0);
  });

  it("keeps the Gate page already in hand when an earlier page fails", async () => {
    let fundingCalls = 0;
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("contract_stats")) return Promise.resolve(json([{ time: 1_797_000_000, open_interest: "2", lsr_account: "1" }]));
      if (href.includes("tickers")) return Promise.resolve(json([{ mark_price: "100", index_price: "100" }]));
      if (href.includes("funding_rate")) {
        fundingCalls += 1;
        if (fundingCalls === 1) return Promise.resolve(json(gateFundingPage(1_797_465_600, 90)));
        return Promise.resolve(json({ label: "TOO_MANY" }, 429));
      }
      return Promise.resolve(json([]));
    });

    const result = await fetchDerivatives("ETH");
    expect(result.source).toBe("Gate.io");
    expect(result.data.funding).toHaveLength(90);
    expect(fundingCalls).toBe(2);
    expect(seen.some((href) => href.includes("bitget.com"))).toBe(false);
  });

  it("does not switch to Bitget when the caller aborts a later Gate page", async () => {
    const controller = new AbortController();
    let fundingCalls = 0;
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("funding_rate")) {
        fundingCalls += 1;
        if (fundingCalls === 1) controller.abort();
        return Promise.resolve(json(gateFundingPage(1_797_465_600, 90)));
      }
      if (href.includes("contract_stats")) return Promise.resolve(json([{ time: 1_797_000_000, open_interest: "1", lsr_account: "1" }]));
      if (href.includes("tickers")) return Promise.resolve(json([{ mark_price: "100", index_price: "99" }]));
      return Promise.resolve(json([]));
    });

    await expect(fetchDerivatives("SOL", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fundingCalls).toBe(1);
    expect(seen.some((href) => href.includes("bitget.com"))).toBe(false);
  });

  it("pages Bitget funding after Gate is down and stops on a short page", async () => {
    const fundingUrls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("gateio")) return Promise.resolve(json({ label: "down" }, 500));
      if (href.includes("history-fund-rate")) {
        fundingUrls.push(href);
        const page = Number(new URL(href).searchParams.get("pageNo"));
        return Promise.resolve(json(bitgetFundingPage(page - 1, page === 2 ? 40 : 100)));
      }
      if (href.includes("account-long-short")) {
        return Promise.resolve(json({ data: [{ longShortAccountRatio: "1.4", ts: "1797465600000" }] }));
      }
      if (href.includes("mix/market/ticker")) {
        return Promise.resolve(json({ data: [{ markPrice: "100", indexPrice: "99" }] }));
      }
      return Promise.resolve(json([]));
    });

    const result = await fetchDerivatives("BTC");
    expect(result.source).toBe("Bitget");
    expect(fundingUrls.map((href) => new URL(href).searchParams.get("pageNo"))).toEqual(["1", "2"]);
    expect(result.data.funding).toHaveLength(140);
    expect(result.data.oi).toEqual([]);
    expect(result.data.lsr).toHaveLength(1);
    expect(result.data.funding[0].time).toBeLessThan(result.data.funding.at(-1)!.time);
  });
});

describe("derivatives host cooldown", () => {
  function gateOk(href: string): Response | null {
    if (href.includes("contract_stats")) return json([{ time: 1_797_000_000, open_interest: "1", lsr_account: "1.1" }]);
    if (href.includes("tickers") && href.includes("gateio")) return json([{ mark_price: "100", index_price: "99" }]);
    if (href.includes("funding_rate") && !href.includes("to=")) return json(gateFundingPage(1_797_465_600, 40));
    return null;
  }

  function bitgetOk(href: string): Response | null {
    if (href.includes("history-fund-rate")) return json(bitgetFundingPage(0, 40));
    if (href.includes("account-long-short")) return json({ data: [{ longShortAccountRatio: "1.4", ts: "1797465600000" }] });
    if (href.includes("mix/market/ticker")) return json({ data: [{ markPrice: "100", indexPrice: "99" }] });
    return null;
  }

  it("skips Gate for the next symbol after the futures host is down", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("gateio")) return Promise.resolve(json({ label: "down" }, 500));
      const bitget = bitgetOk(href);
      if (bitget) return Promise.resolve(bitget);
      return Promise.resolve(json([]));
    });

    const first = await fetchDerivatives("BTC");
    expect(first.source).toBe("Bitget");
    const gateAfterFirst = seen.filter((href) => href.includes("gateio")).length;
    expect(gateAfterFirst).toBeGreaterThan(0);

    const second = await fetchDerivatives("ETH");
    expect(second.source).toBe("Bitget");
    expect(seen.filter((href) => href.includes("gateio"))).toHaveLength(gateAfterFirst);
  });

  it("does not send a queued Gate request after the host has already failed", async () => {
    let gateCalls = 0;
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("gateio")) {
        gateCalls += 1;
        return Promise.resolve(json({ label: "down" }, 429));
      }
      const bitget = bitgetOk(href);
      if (bitget) return Promise.resolve(bitget);
      return Promise.resolve(json([]));
    });

    const [first, second] = await Promise.all([fetchDerivatives("BTC"), fetchDerivatives("ETH")]);
    expect(first.source).toBe("Bitget");
    expect(second.source).toBe("Bitget");
    // Gate retries a 429 once. The second symbol must not start its own round.
    expect(gateCalls).toBeLessThanOrEqual(2);
  });

  it("keeps asking Gate after a later funding page is rate limited", async () => {
    const gateFunding: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("funding_rate")) {
        gateFunding.push(href);
        if (href.includes("to=")) return Promise.resolve(json({ label: "TOO_MANY" }, 429));
        return Promise.resolve(json(gateFundingPage(1_797_465_600, 90)));
      }
      const gate = gateOk(href);
      if (gate) return Promise.resolve(gate);
      return Promise.resolve(json([]));
    });

    const first = await fetchDerivatives("BTC");
    expect(first.source).toBe("Gate.io");
    const second = await fetchDerivatives("ETH");
    expect(second.source).toBe("Gate.io");
    expect(gateFunding.some((href) => href.includes("BTC_USDT") && !href.includes("to="))).toBe(true);
    expect(gateFunding.some((href) => href.includes("ETH_USDT") && !href.includes("to="))).toBe(true);
  });

  it("keeps asking Gate after a contract with no USDT perpetual", async () => {
    const gateCalls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("gateio")) {
        gateCalls.push(href);
        if (href.includes("NOTACOIN")) return Promise.resolve(json([]));
        const gate = gateOk(href);
        if (gate) return Promise.resolve(gate);
      }
      const bitget = bitgetOk(href);
      if (href.includes("NOTACOIN") && href.includes("bitget.com")) {
        return Promise.resolve(json({ code: "00000", data: [] }));
      }
      if (bitget) return Promise.resolve(bitget);
      return Promise.resolve(json([]));
    });

    await expect(fetchDerivatives("NOTACOIN")).rejects.toBeInstanceOf(Error);
    const missing = gateCalls.length;
    expect(missing).toBeGreaterThan(0);
    const next = await fetchDerivatives("BTC");
    expect(next.source).toBe("Gate.io");
    expect(gateCalls.length).toBeGreaterThan(missing);
  });
});
