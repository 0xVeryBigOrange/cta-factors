import { fetchJson, gates, HttpError, isAbort, SKIPPED_STATUS, sourceIsDown } from "./http";
import type { Derivatives } from "../factors/catalog";

type FundingPoint = { time: number; rate: number };

/**
 * Weekly funding momentum compares the last 6 weeks with the 6 weeks before
 * that, so the series has to reach about 12 weeks. Gate returns a ~30-day
 * window per call and Bitget returns 100 rows (~33 days at 8h). Three pages
 * cover the window; a later page that fails keeps what already arrived.
 */
const FUNDING_HISTORY_MS = 86 * 24 * 60 * 60_000;
const MAX_FUNDING_PAGES = 3;
/** Same window as the crypto candle chain. Futures hosts are cooled on their own. */
const COOLDOWN_MS = 3 * 60_000;

const cooldown = new Map<string, number>();

function cooled(id: string): boolean {
  return (cooldown.get(id) ?? 0) > Date.now();
}

function penalize(id: string): void {
  cooldown.set(id, Date.now() + COOLDOWN_MS);
}

/** Skip a futures host that just failed, and record that failure before the gate moves on. */
function sourceHooks(id: string): { beforeFetch: () => boolean; onUnavailable: () => void } {
  return {
    beforeFetch: () => !cooled(id),
    onUnavailable: () => penalize(id),
  };
}

export function clearDerivCooldown(): void {
  cooldown.clear();
}

type Stat = {
  time?: number;
  open_interest?: number | string;
  lsr_account?: number | string;
  mark_price?: number | string;
};

function asNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function mergePoints<T extends { time: number }>(groups: T[][]): T[] {
  const map = new Map<number, T>();
  for (const group of groups) {
    for (const point of group) map.set(point.time, point);
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

async function gateStats(contract: string, interval: string, limit: number, signal?: AbortSignal): Promise<Stat[]> {
  const url = `https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${contract}&interval=${interval}&limit=${limit}`;
  const data = await fetchJson(url, { source: "gate", gate: gates.gate, signal, ...sourceHooks("gate") });
  if (!Array.isArray(data) || data.length === 0) throw new HttpError("gate empty", 404, "gate");
  return data as Stat[];
}

function fundingCovers(points: FundingPoint[]): boolean {
  if (points.length < 2) return false;
  return points[points.length - 1].time - points[0].time >= FUNDING_HISTORY_MS;
}

function parseGateFunding(raw: unknown): FundingPoint[] {
  if (!Array.isArray(raw)) return [];
  const points: FundingPoint[] = [];
  for (const row of raw) {
    const item = row as { r?: string; t?: number };
    const rate = asNumber(item.r);
    const time = asNumber(item.t);
    if (rate == null || time == null) continue;
    points.push({ time: time * 1000, rate });
  }
  return points;
}

function parseBitgetFunding(raw: unknown): FundingPoint[] {
  const rows = (raw as { data?: { fundingRate?: string; fundingTime?: string }[] })?.data ?? [];
  const points: FundingPoint[] = [];
  for (const row of rows) {
    const rate = asNumber(row.fundingRate);
    const time = asNumber(row.fundingTime);
    if (rate == null || time == null) continue;
    points.push({ time, rate });
  }
  return points;
}

/**
 * `load` receives a 0-based page and the oldest timestamp already kept, in seconds.
 * `fullPage` is how many rows a complete page has; fewer means history ran out.
 */
async function pagedFunding(
  load: (page: number, beforeSec: number | undefined) => Promise<FundingPoint[]>,
  fullPage: number,
  signal?: AbortSignal,
): Promise<FundingPoint[]> {
  const pages: FundingPoint[][] = [];
  let beforeSec: number | undefined;
  for (let page = 0; page < MAX_FUNDING_PAGES; page++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let batch: FundingPoint[];
    try {
      batch = await load(page, beforeSec);
    } catch (error) {
      if (isAbort(error) || page === 0) throw error;
      break;
    }
    if (!batch.length) break;
    pages.push(batch);
    const merged = mergePoints(pages);
    if (fundingCovers(merged) || batch.length < fullPage) return merged;
    const oldestSec = Math.round(merged[0].time / 1000);
    if (beforeSec != null && oldestSec >= beforeSec) return merged;
    beforeSec = oldestSec;
  }
  return mergePoints(pages);
}

async function gateFunding(contract: string, signal?: AbortSignal): Promise<FundingPoint[]> {
  return pagedFunding(
    async (page, beforeSec) => {
      const cursor = beforeSec == null ? "" : `&to=${beforeSec}`;
      const url = `https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${contract}&limit=1000${cursor}`;
      const raw = await fetchJson(url, {
        source: "gate",
        gate: gates.gate,
        signal,
        // A later page is optional. A 429 there must not cool Gate: the newest
        // funding rows are already usable, and weekly momentum can stay short.
        ...(page === 0 ? sourceHooks("gate") : { rateLimitRetries: 0 }),
      });
      return parseGateFunding(raw);
    },
    80,
    signal,
  );
}

async function bitgetFunding(symbol: string, signal?: AbortSignal): Promise<FundingPoint[]> {
  return pagedFunding(
    async (page) => {
      const url = `https://api.bitget.com/api/v2/mix/market/history-fund-rate?symbol=${symbol}&productType=USDT-FUTURES&pageSize=100&pageNo=${page + 1}`;
      const raw = await fetchJson(url, {
        source: "bitget",
        gate: gates.bitget,
        signal,
        ...(page === 0 ? sourceHooks("bitget") : { rateLimitRetries: 0 }),
      });
      return parseBitgetFunding(raw);
    },
    100,
    signal,
  );
}

function pointsFromStats(rows: Stat[], field: "open_interest" | "lsr_account"): { time: number; value: number }[] {
  const points: { time: number; value: number }[] = [];
  for (const row of rows) {
    const time = asNumber(row.time);
    const value = asNumber(row[field]);
    if (time == null || value == null) continue;
    points.push({ time: time * 1000, value });
  }
  return points;
}

async function fromGate(base: string, signal?: AbortSignal): Promise<{ data: Derivatives; source: string }> {
  const contract = `${base}_USDT`;
  const [intraday, hourly, daily, fundingRaw, tickerRaw] = await Promise.all([
    gateStats(contract, "5m", 100, signal),
    gateStats(contract, "1h", 200, signal),
    gateStats(contract, "1d", 90, signal),
    gateFunding(contract, signal),
    fetchJson(`https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${contract}`, {
      source: "gate",
      gate: gates.gate,
      signal,
      ...sourceHooks("gate"),
    }),
  ]);
  const stats = [intraday, hourly, daily];
  const funding = fundingRaw;
  const ticker = Array.isArray(tickerRaw) ? (tickerRaw[0] as { mark_price?: string; index_price?: string } | undefined) : undefined;
  const mark = asNumber(ticker?.mark_price);
  const index = asNumber(ticker?.index_price);
  const basis = mark != null && index != null && index !== 0 ? (mark - index) / index : null;
  return {
    source: "Gate.io",
    data: {
      funding,
      oi: mergePoints(stats.map((rows) => pointsFromStats(rows, "open_interest"))),
      lsr: mergePoints(stats.map((rows) => pointsFromStats(rows, "lsr_account"))).map((point) => ({
        time: point.time,
        ratio: point.value,
      })),
      basis,
    },
  };
}

async function fromBitget(base: string, signal?: AbortSignal): Promise<{ data: Derivatives; source: string }> {
  const symbol = `${base}USDT`;
  const [fundingRaw, ratioRaw, tickerRaw] = await Promise.all([
    bitgetFunding(symbol, signal),
    fetchJson(`https://api.bitget.com/api/v2/mix/market/account-long-short?symbol=${symbol}&productType=USDT-FUTURES&period=1h`, {
      source: "bitget",
      gate: gates.bitget,
      signal,
      ...sourceHooks("bitget"),
    }),
    fetchJson(`https://api.bitget.com/api/v2/mix/market/ticker?symbol=${symbol}&productType=USDT-FUTURES`, {
      source: "bitget",
      gate: gates.bitget,
      signal,
      ...sourceHooks("bitget"),
    }),
  ]);
  const fundingRows = fundingRaw;
  const lsr = ((ratioRaw as { data?: { longShortAccountRatio?: string; ts?: string }[] }).data ?? [])
    .map((row) => {
      const ratio = asNumber(row.longShortAccountRatio);
      const time = asNumber(row.ts);
      if (ratio == null || time == null) return null;
      return { time, ratio };
    })
    .filter((row): row is { time: number; ratio: number } => !!row)
    .sort((a, b) => a.time - b.time);
  const ticker = ((tickerRaw as { data?: Record<string, string>[] }).data ?? [])[0];
  const mark = asNumber(ticker?.markPrice);
  const index = asNumber(ticker?.indexPrice);
  const basis = mark != null && index != null && index !== 0 ? (mark - index) / index : null;
  if (!fundingRows.length && !lsr.length && basis == null) throw new HttpError("bitget empty", 404, "bitget");
  return { source: "Bitget", data: { funding: fundingRows, oi: [], lsr, basis } };
}

export async function fetchDerivatives(base: string, signal?: AbortSignal): Promise<{ data: Derivatives; source: string }> {
  let lastError: unknown = null;
  if (!cooled("gate")) {
    try {
      return await fromGate(base, signal);
    } catch (error) {
      if (isAbort(error)) throw error;
      lastError = error;
      if (!(error instanceof HttpError && error.status === SKIPPED_STATUS) && sourceIsDown(error)) penalize("gate");
    }
  }
  if (!cooled("bitget")) {
    try {
      return await fromBitget(base, signal);
    } catch (error) {
      if (isAbort(error)) throw error;
      if (!(error instanceof HttpError && error.status === SKIPPED_STATUS) && sourceIsDown(error)) penalize("bitget");
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new HttpError("衍生品数据不可用", 503, "derivatives");
}
