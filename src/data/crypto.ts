import type { Candle, Timeframe } from "../types";
import { timeframeMs } from "../types";
import { fetchJson, gates, HttpError, isAbort, SKIPPED_STATUS, sourceIsDown } from "./http";
import { resample, sortCandles } from "./resample";

const BINANCE_INTERVAL: Record<Timeframe, string> = {
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
  "1w": "1w",
};

const OKX_BAR: Record<Timeframe, string> = {
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1H",
  "4h": "4H",
  // 1D / 1W open at 00:00 UTC+8. Binance, Gate, and Coinbase open the UTC day
  // and the Monday week at 00:00 UTC. 1Dutc / 1Wutc keep that boundary when
  // Binance is blocked, so daily and weekly factors are not shifted by 8 hours.
  "1d": "1Dutc",
  "1w": "1Wutc",
};

const GATE_INTERVAL: Record<Timeframe, string> = {
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
  "1w": "7d",
};

const BITGET_GRANULARITY: Record<Timeframe, string> = {
  "5m": "5min",
  "15m": "15min",
  "30m": "30min",
  "1h": "1h",
  "4h": "4h",
  // Same UTC session as OKX 1Dutc / 1Wutc. 1day / 1week open at 00:00 UTC+8.
  "1d": "1Dutc",
  "1w": "1Wutc",
};

const KRAKEN_INTERVAL: Record<Timeframe, number> = {
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "4h": 240,
  "1d": 1440,
  "1w": 10080,
};

/** Coinbase has no 30m, 4h, or weekly candles. Those bars are rolled up from a finer native series. */
const COINBASE_GRANULARITY: Partial<Record<Timeframe, number>> = {
  "5m": 300,
  "15m": 900,
  "30m": 900,
  "1h": 3600,
  "4h": 3600,
  "1d": 86400,
  "1w": 86400,
};

const GECKO_IDS: Record<string, string> = {
  BTC: "bitcoin",
  ETH: "ethereum",
  SOL: "solana",
  BNB: "binancecoin",
  XRP: "ripple",
  DOGE: "dogecoin",
  ADA: "cardano",
  AVAX: "avalanche-2",
  LINK: "chainlink",
  DOT: "polkadot",
  TON: "the-open-network",
  TRX: "tron",
  SHIB: "shiba-inu",
  LTC: "litecoin",
  BCH: "bitcoin-cash",
  UNI: "uniswap",
  ATOM: "cosmos",
  NEAR: "near",
  APT: "aptos",
  FIL: "filecoin",
  OP: "optimism",
  ARB: "arbitrum",
  SUI: "sui",
  INJ: "injective-protocol",
  AAVE: "aave",
  TIA: "celestia",
  HBAR: "hedera-hashgraph",
  XLM: "stellar",
};

const cooldown = new Map<string, number>();

export type CandleBundle = { candles: Candle[]; source: string };

function cooled(id: string): boolean {
  return (cooldown.get(id) ?? 0) > Date.now();
}

function penalize(id: string): void {
  cooldown.set(id, Date.now() + 3 * 60_000);
}

/** Skip a host that just failed, and record that failure before the gate moves on. */
function sourceHooks(id: string): { beforeFetch: () => boolean; onUnavailable: () => void } {
  return {
    beforeFetch: () => !cooled(id),
    onUnavailable: () => penalize(id),
  };
}

/** Daily and weekly bars share one chart. Long enough that a refresh does not fetch it again. */
const GECKO_CANDLE_TTL_MS = 5 * 60_000;
/** Shorter than the quote refresh, so the header can move without another burst. */
const GECKO_QUOTE_TTL_MS = 45_000;

type GeckoEntry = { expires: number; promise: Promise<unknown> };

const geckoCache = new Map<string, GeckoEntry>();

/** Same native series feeds 15m and 30m, 1h and 4h, and 1d and 1w during one load. */
const COINBASE_CANDLE_TTL_MS = 20_000;

type CoinbaseEntry = { expires: number; promise: Promise<Candle[]> };

const coinbaseCache = new Map<string, CoinbaseEntry>();

export function clearCryptoCooldown(): void {
  cooldown.clear();
  geckoCache.clear();
  coinbaseCache.clear();
  gates.gecko.reset();
}

/**
 * One CoinGecko URL at a time. A 429 deletes the entry and cools the host;
 * a later read of a URL that already succeeded returns that body and does not
 * queue on the 15s gate. A miss while cooled fails immediately.
 */
function geckoCached(url: string, signal: AbortSignal | undefined, ttl: number): Promise<unknown> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const hit = geckoCache.get(url);
  if (hit && (hit.expires > Date.now() || cooled("coingecko"))) return hit.promise;
  if (cooled("coingecko")) throw new HttpError("coingecko 已冷却", SKIPPED_STATUS, "coingecko");
  const promise = fetchJson(url, {
    source: "coingecko",
    gate: gates.gecko,
    signal,
    rateLimitRetries: 0,
    ...sourceHooks("coingecko"),
  });
  const entry: GeckoEntry = { expires: Date.now() + ttl, promise };
  geckoCache.set(url, entry);
  promise.then(
    () => {
      entry.expires = Date.now() + ttl;
    },
    () => {
      if (geckoCache.get(url)?.promise === promise) geckoCache.delete(url);
    },
  );
  return promise;
}

function makeCandle(time: number, open: unknown, high: unknown, low: unknown, close: unknown, volume: unknown): Candle | null {
  const candle: Candle = {
    time: time < 1e12 ? time * 1000 : time,
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    volume: Number(volume) || 0,
  };
  if (![candle.time, candle.open, candle.high, candle.low, candle.close].every(Number.isFinite) || candle.close <= 0) return null;
  return candle;
}

function spacingOk(candles: Candle[], tf: Timeframe): boolean {
  if (candles.length < 3) return candles.length > 0;
  const deltas = [];
  for (let i = 1; i < candles.length; i++) deltas.push(candles[i].time - candles[i - 1].time);
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  const expected = timeframeMs(tf);
  return median > expected * 0.45 && median < expected * 2.2;
}

async function fromBinance(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  const url = `https://data-api.binance.vision/api/v3/klines?symbol=${base}USDT&interval=${BINANCE_INTERVAL[tf]}&limit=1000`;
  const data = await fetchJson(url, { source: "binance", gate: gates.binance, signal, ...sourceHooks("binance") });
  if (!Array.isArray(data)) return [];
  return sortCandles(
    data.flatMap((row) => {
      if (!Array.isArray(row)) return [];
      const candle = makeCandle(Number(row[0]), row[1], row[2], row[3], row[4], row[5]);
      return candle ? [candle] : [];
    }),
  );
}

/** OKX `/market/candles` returns at most this many rows, newest first. */
const OKX_PAGE_LIMIT = 300;

function parseOkxCandles(data: { code?: string; data?: unknown[] }): { candles: Candle[]; rows: number } {
  if (data.code && data.code !== "0") return { candles: [], rows: 0 };
  const rows = data.data ?? [];
  return {
    rows: rows.length,
    candles: sortCandles(
      rows.flatMap((row) => {
        if (!Array.isArray(row)) return [];
        const candle = makeCandle(Number(row[0]), row[1], row[2], row[3], row[4], row[5]);
        return candle ? [candle] : [];
      }),
    ),
  };
}

/** Later candles win, so the latest page keeps the still-forming bar. */
function mergeCandles(older: Candle[], newer: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const candle of older) byTime.set(candle.time, candle);
  for (const candle of newer) byTime.set(candle.time, candle);
  return sortCandles([...byTime.values()]);
}

async function okxPage(
  base: string,
  tf: Timeframe,
  signal: AbortSignal | undefined,
  after?: number,
): Promise<{ candles: Candle[]; rows: number }> {
  const cursor = after == null ? "" : `&after=${after}`;
  const url = `https://www.okx.com/api/v5/market/candles?instId=${base}-USDT&bar=${OKX_BAR[tf]}&limit=${OKX_PAGE_LIMIT}${cursor}`;
  // The earlier page is optional. A 429 there must not cool OKX or wait out a retry:
  // the newest 300 bars are already usable, and CoinGecko is the rate-limited last resort.
  const data = (await fetchJson(url, {
    source: "okx",
    gate: gates.okx,
    signal,
    ...(after == null ? sourceHooks("okx") : { rateLimitRetries: 0 }),
  })) as { code?: string; data?: unknown[] };
  return parseOkxCandles(data);
}

async function fromOkx(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  const latest = await okxPage(base, tf, signal);
  if (latest.rows < OKX_PAGE_LIMIT || latest.candles.length === 0) return latest.candles;
  try {
    const earlier = await okxPage(base, tf, signal, latest.candles[0].time);
    if (!earlier.candles.length) return latest.candles;
    const merged = mergeCandles(earlier.candles, latest.candles);
    // A bad earlier page must not throw away the newest bars.
    if (!spacingOk(merged, tf) || merged.length <= latest.candles.length) return latest.candles;
    return merged;
  } catch (error) {
    if (isAbort(error)) throw error;
    return latest.candles;
  }
}

async function fromGate(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  const url = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${base}_USDT&interval=${GATE_INTERVAL[tf]}&limit=999`;
  const data = await fetchJson(url, { source: "gate", gate: gates.gate, signal, ...sourceHooks("gate") });
  if (!Array.isArray(data)) return [];
  return sortCandles(
    data.flatMap((row) => {
      if (!Array.isArray(row)) return [];
      const candle = makeCandle(Number(row[0]), row[5], row[3], row[4], row[2], row[6]);
      return candle ? [candle] : [];
    }),
  );
}

/** Spot candles ask for 1000, but 1Dutc stops at 300 and 1Wutc stops at 100. */
const BITGET_PAGE_LIMIT = 1000;
/** `fetchCryptoCandles` stops walking once a venue reaches this length. */
const BITGET_HISTORY_TARGET = 240;
/** 100-bar weekly pages need three earlier calls to pass 240. */
const BITGET_MAX_EARLIER_PAGES = 3;

function parseBitgetCandles(data: { code?: string; data?: unknown[] }): Candle[] {
  if (data.code && data.code !== "00000") return [];
  return sortCandles(
    (data.data ?? []).flatMap((row) => {
      if (!Array.isArray(row)) return [];
      const candle = makeCandle(Number(row[0]), row[1], row[2], row[3], row[4], row[5]);
      return candle ? [candle] : [];
    }),
  );
}

async function bitgetPage(
  base: string,
  tf: Timeframe,
  signal: AbortSignal | undefined,
  endTime?: number,
): Promise<Candle[]> {
  const cursor = endTime == null ? "" : `&endTime=${endTime}`;
  const url = `https://api.bitget.com/api/v2/spot/market/candles?symbol=${base}USDT&granularity=${BITGET_GRANULARITY[tf]}&limit=${BITGET_PAGE_LIMIT}${cursor}`;
  // An earlier page is optional. A 429 there must not cool Bitget: the newest
  // bars are already usable, and a later venue can still fill a short series.
  const data = (await fetchJson(url, {
    source: "bitget",
    gate: gates.bitget,
    signal,
    ...(endTime == null ? sourceHooks("bitget") : { rateLimitRetries: 0 }),
  })) as { code?: string; data?: unknown[] };
  return parseBitgetCandles(data);
}

async function fromBitget(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  const latest = await bitgetPage(base, tf, signal);
  // 1Wutc returns 100 bars, short of SMA200, EWMAC 32/128, and TSMOM 120/250.
  // endTime walks backward; a full earlier page repeats the oldest stamp.
  if (latest.length === 0 || latest.length >= BITGET_HISTORY_TARGET) return latest;
  let merged = latest;
  try {
    for (let page = 0; page < BITGET_MAX_EARLIER_PAGES; page++) {
      const earlier = await bitgetPage(base, tf, signal, merged[0].time);
      if (!earlier.length) break;
      const next = mergeCandles(earlier, merged);
      if (!spacingOk(next, tf) || next.length <= merged.length) break;
      merged = next;
      if (merged.length >= BITGET_HISTORY_TARGET) break;
    }
  } catch (error) {
    if (isAbort(error)) throw error;
    return merged;
  }
  return merged;
}

/** Kraken lists BTC as XBT. Other bases match the spot ticker, including DOGE. */
function krakenAsset(base: string): string {
  return base === "BTC" ? "XBT" : base;
}

/**
 * Prefer the USDT book so Kraken stays close to Binance, OKX, Gate, and Bitget.
 * Several universe names, TRX among them, have no USDT pair. Those still trade
 * against USD, which is also what Coinbase quotes. TRX is missing on Coinbase,
 * so without the USD pair a short-timeframe fallback would skip Kraken and
 * then have nowhere left to go: CoinGecko has no 5m to 1h.
 */
function krakenPairs(base: string): [string, string] {
  const asset = krakenAsset(base);
  return [`${asset}USDT`, `${asset}USD`];
}

function krakenUnknownPair(error: string[] | undefined): boolean {
  return !!error?.some((item) => /unknown asset pair/i.test(item));
}

/**
 * Kraken often answers HTTP 200 with an error body. A missing pair is local to
 * that symbol. Rate limits, lockouts, and service errors mean the host is down.
 */
function krakenUnavailable(error: string[] | undefined): boolean {
  if (!error?.length) return false;
  return error.some((item) => !/unknown asset pair/i.test(item));
}

function throwIfKrakenUnavailable(data: { error?: string[] }): void {
  if (!krakenUnavailable(data.error)) return;
  const detail = data.error?.join("; ") || "unavailable";
  const limited = data.error?.some((item) => /rate limit|lockout|too many/i.test(item));
  throw new HttpError(`kraken ${detail}`, limited ? 429 : 503, "kraken");
}

function parseKrakenCandles(data: { error?: string[]; result?: Record<string, unknown> }): Candle[] {
  if (data.error?.length) return [];
  const rows = Object.entries(data.result ?? {}).find(([key]) => key !== "last")?.[1];
  if (!Array.isArray(rows)) return [];
  return sortCandles(
    rows.flatMap((row) => {
      if (!Array.isArray(row)) return [];
      const candle = makeCandle(Number(row[0]), row[1], row[2], row[3], row[4], row[6]);
      return candle ? [candle] : [];
    }),
  );
}

async function krakenOhlc(
  pair: string,
  interval: number,
  signal?: AbortSignal,
): Promise<{ error?: string[]; result?: Record<string, unknown> }> {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${interval}`;
  return (await fetchJson(url, { source: "kraken", gate: gates.kraken, signal, ...sourceHooks("kraken") })) as {
    error?: string[];
    result?: Record<string, unknown>;
  };
}

async function fromKraken(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  // Native 10080-minute bars open Thursday 00:00 UTC, because the Unix epoch
  // is a Thursday. Binance, Gate, OKX 1Wutc and Bitget 1Wutc open Monday.
  // Daily bars are UTC midnight, so the week is rebuilt from those instead.
  const interval = tf === "1w" ? KRAKEN_INTERVAL["1d"] : KRAKEN_INTERVAL[tf];
  const [usdtPair, usdPair] = krakenPairs(base);
  const primary = await krakenOhlc(usdtPair, interval, signal);
  // HTTP 200 plus "Rate limit exceeded" used to look like an empty book, so the
  // next symbol asked Kraken again. Treat that body as the host being down.
  throwIfKrakenUnavailable(primary);
  let candles = parseKrakenCandles(primary);
  // An unknown USDT pair is not a Kraken outage. Ask the USD book once.
  if (!candles.length && krakenUnknownPair(primary.error)) {
    const secondary = await krakenOhlc(usdPair, interval, signal);
    throwIfKrakenUnavailable(secondary);
    candles = parseKrakenCandles(secondary);
  }
  if (tf === "1w") return resample(candles, timeframeMs("1w"), MONDAY_UTC_MS);
  return candles;
}

const DAY_MS = 24 * 60 * 60_000;
/** Unix epoch is Thursday, so this lands weekly buckets on Monday 00:00 UTC. */
const MONDAY_UTC_MS = 4 * DAY_MS;

async function coinbaseNative(base: string, granularity: number, signal?: AbortSignal): Promise<Candle[]> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const key = `${base}:${granularity}`;
  const hit = coinbaseCache.get(key);
  // The page loads several periods at once. 15m and 30m, 1h and 4h, and 1d
  // and 1w have to join the request that is already in flight, not only a
  // response that has already landed.
  if (hit && hit.expires > Date.now()) return hit.promise;
  const url = `https://api.exchange.coinbase.com/products/${base}-USD/candles?granularity=${granularity}`;
  const promise = fetchJson(url, { source: "coinbase", gate: gates.coinbase, signal, ...sourceHooks("coinbase") }).then(
    (data) => {
      if (!Array.isArray(data)) return [];
      return sortCandles(
        data.flatMap((row) => {
          if (!Array.isArray(row)) return [];
          const candle = makeCandle(Number(row[0]), row[3], row[2], row[1], row[4], row[5]);
          return candle ? [candle] : [];
        }),
      );
    },
  );
  const entry: CoinbaseEntry = { expires: Date.now() + COINBASE_CANDLE_TTL_MS, promise };
  coinbaseCache.set(key, entry);
  promise.then(
    () => {
      entry.expires = Date.now() + COINBASE_CANDLE_TTL_MS;
    },
    () => {
      if (coinbaseCache.get(key)?.promise === promise) coinbaseCache.delete(key);
    },
  );
  return promise;
}

async function fromCoinbase(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  const granularity = COINBASE_GRANULARITY[tf];
  if (!granularity) return [];
  const candles = await coinbaseNative(base, granularity, signal);
  // 4h stays on UTC buckets, matching Binance and the other crypto venues.
  // The week opens Monday 00:00 UTC, same as Kraken and CoinGecko.
  if (tf === "30m") return resample(candles, timeframeMs("30m"));
  if (tf === "4h") return resample(candles, timeframeMs("4h"));
  if (tf === "1w") return resample(candles, timeframeMs("1w"), MONDAY_UTC_MS);
  return candles;
}

/**
 * One candle per UTC day from CoinGecko `/market_chart?interval=daily`.
 * That series is midnight prices plus a trailing intraday print of "now".
 * The print is the same day, so it updates the close instead of becoming its own bar.
 * Volume is the latest 24h total for that day, not the sum of the two prints.
 */
export function coinGeckoDailyCandles(prices: unknown, volumes: unknown): Candle[] {
  const volumeAt = new Map<number, number>();
  if (Array.isArray(volumes)) {
    for (const row of volumes) {
      if (!Array.isArray(row)) continue;
      const time = Number(row[0]);
      const volume = Number(row[1]);
      if (Number.isFinite(time) && Number.isFinite(volume) && volume > 0) volumeAt.set(time, volume);
    }
  }
  const days = new Map<number, Candle>();
  if (Array.isArray(prices)) {
    const rows = prices.filter((row): row is unknown[] => Array.isArray(row));
    rows.sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const row of rows) {
      const time = Number(row[0]);
      const price = Number(row[1]);
      if (!Number.isFinite(time) || !(price > 0)) continue;
      const day = Math.floor(time / DAY_MS) * DAY_MS;
      const volume = volumeAt.get(time) ?? 0;
      const existing = days.get(day);
      if (!existing) {
        days.set(day, { time: day, open: price, high: price, low: price, close: price, volume });
      } else {
        existing.high = Math.max(existing.high, price);
        existing.low = Math.min(existing.low, price);
        existing.close = price;
        if (volume > 0) existing.volume = volume;
      }
    }
  }
  return sortCandles([...days.values()]);
}

async function fromCoinGecko(base: string, tf: Timeframe, signal?: AbortSignal): Promise<Candle[]> {
  if (tf === "5m" || tf === "15m" || tf === "30m" || tf === "1h") return [];
  const id = GECKO_IDS[base];
  if (!id) return [];
  // OHLC with days >= 31 is a 4-day candle. Daily spacing then fails the
  // 0.45×–2.2× check, so the documented daily fallback never returned bars.
  // days=30 is still 4-hour OHLC and stays the 4h path. Daily and weekly use
  // the daily market chart (about a year) instead.
  if (tf === "4h") {
    const url = `https://api.coingecko.com/api/v3/coins/${id}/ohlc?vs_currency=usd&days=30`;
    const data = await geckoCached(url, signal, GECKO_CANDLE_TTL_MS);
    if (!Array.isArray(data)) return [];
    return sortCandles(
      data.flatMap((row) => {
        if (!Array.isArray(row)) return [];
        const candle = makeCandle(Number(row[0]), row[1], row[2], row[3], row[4], 0);
        return candle ? [candle] : [];
      }),
    );
  }
  const url = `https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=usd&days=365&interval=daily`;
  const data = (await geckoCached(url, signal, GECKO_CANDLE_TTL_MS)) as {
    prices?: unknown;
    total_volumes?: unknown;
  };
  const candles = coinGeckoDailyCandles(data?.prices, data?.total_volumes);
  if (tf === "1w") return resample(candles, timeframeMs("1w"), MONDAY_UTC_MS);
  return candles;
}

const PROVIDERS: { id: string; label: string; fetch: (base: string, tf: Timeframe, signal?: AbortSignal) => Promise<Candle[]> }[] = [
  { id: "binance", label: "Binance", fetch: fromBinance },
  { id: "okx", label: "OKX", fetch: fromOkx },
  { id: "gate", label: "Gate.io", fetch: fromGate },
  { id: "bitget", label: "Bitget", fetch: fromBitget },
  { id: "kraken", label: "Kraken", fetch: fromKraken },
  { id: "coinbase", label: "Coinbase", fetch: fromCoinbase },
  { id: "coingecko", label: "CoinGecko", fetch: fromCoinGecko },
];

export async function fetchCryptoCandles(base: string, tf: Timeframe, signal?: AbortSignal): Promise<CandleBundle> {
  let best: CandleBundle | null = null;
  let lastError: unknown = null;
  for (const provider of PROVIDERS) {
    // CoinGecko stays in the loop while cooled so a chart fetched before the
    // 429 can still be reused. A miss returns before the rate-limit gate.
    if (cooled(provider.id) && provider.id !== "coingecko") continue;
    try {
      const candles = await provider.fetch(base, tf, signal);
      if (candles.length < 20 || !spacingOk(candles, tf)) continue;
      if (!best || candles.length > best.candles.length) best = { candles, source: provider.label };
      if (candles.length >= 240) return best;
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof HttpError && error.status === SKIPPED_STATUS) continue;
      lastError = error;
      if (sourceIsDown(error)) penalize(provider.id);
    }
  }
  if (best) return best;
  if (lastError instanceof HttpError) throw lastError;
  throw new HttpError(`找不到 ${base}USDT 的 ${tf} 行情`, 404, "crypto");
}

export type CryptoQuote = { price: number; changePercent: number; source: string };

function asQuote(price: unknown, changePercent: unknown, source: string): CryptoQuote | null {
  const last = Number(price);
  const change = Number(changePercent);
  if (!Number.isFinite(last) || last <= 0) return null;
  return { price: last, changePercent: Number.isFinite(change) ? change : 0, source };
}

function percentFromOpen(last: number, open: number): number {
  if (!(open > 0) || !Number.isFinite(last)) return 0;
  return ((last - open) / open) * 100;
}

async function quoteBinance(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  const data = (await fetchJson(`https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${base}USDT`, {
    source: "binance",
    gate: gates.binance,
    signal,
    ...sourceHooks("binance"),
  })) as { lastPrice?: string; priceChangePercent?: string };
  return asQuote(data.lastPrice, data.priceChangePercent, "Binance");
}

async function quoteOkx(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  const data = (await fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${base}-USDT`, {
    source: "okx",
    gate: gates.okx,
    signal,
    ...sourceHooks("okx"),
  })) as { code?: string; data?: Array<{ last?: string; open24h?: string }> };
  if (data.code && data.code !== "0") return null;
  const row = data.data?.[0];
  const last = Number(row?.last);
  return asQuote(last, percentFromOpen(last, Number(row?.open24h)), "OKX");
}

async function quoteGate(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  const data = await fetchJson(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${base}_USDT`, {
    source: "gate",
    gate: gates.gate,
    signal,
    ...sourceHooks("gate"),
  });
  const row = (Array.isArray(data) ? data[0] : null) as { last?: string; change_percentage?: string } | null;
  return asQuote(row?.last, row?.change_percentage, "Gate.io");
}

async function quoteBitget(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  const data = (await fetchJson(`https://api.bitget.com/api/v2/spot/market/tickers?symbol=${base}USDT`, {
    source: "bitget",
    gate: gates.bitget,
    signal,
    ...sourceHooks("bitget"),
  })) as { code?: string; data?: Array<{ lastPr?: string; open?: string; change24h?: string }> };
  if (data.code && data.code !== "00000") return null;
  const row = data.data?.[0];
  const last = Number(row?.lastPr);
  // change24h is a ratio (-0.04381), not a percent. An empty field falls back to the 24h open.
  const raw = row?.change24h;
  const ratio = raw == null || raw === "" ? Number.NaN : Number(raw);
  const change = Number.isFinite(ratio) ? ratio * 100 : percentFromOpen(last, Number(row?.open));
  return asQuote(last, change, "Bitget");
}

async function quoteCoinbase(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  const data = (await fetchJson(`https://api.exchange.coinbase.com/products/${base}-USD/stats`, {
    source: "coinbase",
    gate: gates.coinbase,
    signal,
    ...sourceHooks("coinbase"),
  })) as { last?: string; open?: string };
  const last = Number(data.last);
  return asQuote(last, percentFromOpen(last, Number(data.open)), "Coinbase");
}

async function quoteCoinGecko(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  const id = GECKO_IDS[base];
  if (!id) return null;
  const data = (await geckoCached(
    `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd&include_24hr_change=true`,
    signal,
    GECKO_QUOTE_TTL_MS,
  )) as Record<string, { usd?: number; usd_24h_change?: number }>;
  const row = data?.[id];
  return asQuote(row?.usd, row?.usd_24h_change, "CoinGecko");
}

const QUOTE_PROVIDERS: { id: string; fetch: (base: string, signal?: AbortSignal) => Promise<CryptoQuote | null> }[] = [
  { id: "binance", fetch: quoteBinance },
  { id: "okx", fetch: quoteOkx },
  { id: "gate", fetch: quoteGate },
  { id: "bitget", fetch: quoteBitget },
  { id: "coinbase", fetch: quoteCoinbase },
  { id: "coingecko", fetch: quoteCoinGecko },
];

/**
 * Last price and 24h change. Same cooldown as the candle chain, so a host
 * that just failed klines is not asked again. Kraken's ticker open is the
 * session open, not the price 24 hours ago, so it is not a quote source.
 */
export async function fetchCryptoQuote(base: string, signal?: AbortSignal): Promise<CryptoQuote | null> {
  for (const provider of QUOTE_PROVIDERS) {
    if (cooled(provider.id) && provider.id !== "coingecko") continue;
    try {
      const quote = await provider.fetch(base, signal);
      if (quote) return quote;
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof HttpError && error.status === SKIPPED_STATUS) continue;
      if (sourceIsDown(error)) penalize(provider.id);
    }
  }
  return null;
}

export { BINANCE_INTERVAL };
