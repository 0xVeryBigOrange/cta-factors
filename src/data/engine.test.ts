import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCryptoCooldown } from "./crypto";
import { clearDerivCooldown } from "./derivatives";
import { Engine } from "./engine";
import { gates } from "./http";

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  clearCryptoCooldown();
  clearDerivCooldown();
  for (const gate of Object.values(gates)) gate.reset();
  // Node 22 exposes WebSocket, but the engine timers live on window.
  vi.stubGlobal("WebSocket", undefined);
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const STEP_MS: Record<string, number> = {
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000,
};

function binanceBars(interval: string, count: number): unknown[][] {
  const step = STEP_MS[interval] ?? STEP_MS["1h"];
  const start = Date.UTC(2024, 0, 1);
  return Array.from({ length: count }, (_, index) => [start + index * step, "100", "110", "90", "105", "12"]);
}

function gateFunding(count: number) {
  const newest = 1_797_465_600;
  return Array.from({ length: count }, (_, index) => ({ r: "0.0001", t: newest - index * 8 * 60 * 60 }));
}

async function waitFor(probe: () => boolean, label: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 2_000) {
    if (probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("crypto quote independence", () => {
  it("keeps the spot quote when perpetual stats are down", async () => {
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("data-api.binance.vision") && href.includes("/klines")) {
        const interval = new URL(href).searchParams.get("interval") ?? "1h";
        return Promise.resolve(json(binanceBars(interval, 240)));
      }
      if (href.includes("data-api.binance.vision") && href.includes("/ticker/24hr")) {
        return Promise.resolve(json({ lastPrice: "105", priceChangePercent: "2.5" }));
      }
      if (href.includes("gateio") || href.includes("bitget.com")) {
        return Promise.resolve(json({ label: "down" }, 500));
      }
      return Promise.resolve(json([]));
    });

    const engine = new Engine();
    const item = { market: "crypto" as const, symbol: "BTC" };
    engine.setScope([item], item);
    await waitFor(() => engine.getSnapshot().quotes["crypto:BTC"]?.price === 105, "BTC quote");
    await waitFor(() => engine.getSnapshot().deriv["crypto:BTC"]?.status === "error", "BTC derivatives error");
    await waitFor(() => engine.getSnapshot().series["crypto:BTC:1h"]?.status === "ready", "BTC 1h candles");

    const snap = engine.getSnapshot();
    expect(snap.quotes["crypto:BTC"]).toMatchObject({ price: 105, changePercent: 2.5, source: "Binance" });
    expect(snap.deriv["crypto:BTC"]?.status).toBe("error");
    expect(snap.series["crypto:BTC:1h"]?.status).toBe("ready");
  });

  it("still records derivatives when the spot quote and the perpetual stats both arrive", async () => {
    vi.stubGlobal("fetch", (url: string) => {
      const href = String(url);
      if (href.includes("data-api.binance.vision") && href.includes("/klines")) {
        const interval = new URL(href).searchParams.get("interval") ?? "1h";
        return Promise.resolve(json(binanceBars(interval, 240)));
      }
      if (href.includes("data-api.binance.vision") && href.includes("/ticker/24hr")) {
        return Promise.resolve(json({ lastPrice: "210", priceChangePercent: "-1.25" }));
      }
      if (href.includes("contract_stats")) {
        return Promise.resolve(json([{ time: 1_797_000_000, open_interest: "12", lsr_account: "1.1" }]));
      }
      if (href.includes("futures/usdt/tickers")) {
        return Promise.resolve(json([{ mark_price: "100", index_price: "99" }]));
      }
      if (href.includes("funding_rate")) return Promise.resolve(json(gateFunding(40)));
      return Promise.resolve(json([]));
    });

    const engine = new Engine();
    const item = { market: "crypto" as const, symbol: "ETH" };
    engine.setScope([item], item);
    await waitFor(() => engine.getSnapshot().quotes["crypto:ETH"]?.price === 210, "ETH quote");
    await waitFor(() => engine.getSnapshot().deriv["crypto:ETH"]?.status === "ready", "ETH derivatives");
    await waitFor(() => engine.getSnapshot().series["crypto:ETH:1h"]?.status === "ready", "ETH 1h candles");

    const snap = engine.getSnapshot();
    expect(snap.quotes["crypto:ETH"]).toMatchObject({ price: 210, changePercent: -1.25, source: "Binance" });
    expect(snap.deriv["crypto:ETH"]?.source).toBe("Gate.io");
    expect(snap.deriv["crypto:ETH"]?.basis).toBeCloseTo((100 - 99) / 99);
  });
});
