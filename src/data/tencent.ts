import type { Candle } from "../types";
import { fetchText, gates, isAbort } from "./http";
import { sortCandles } from "./resample";

export type TencentQuote = {
  code: string;
  name?: string;
  price?: number;
  changePercent?: number;
};

const CODE_CACHE = new Map<string, string | null>();

export function knownTencentCode(symbol: string, preset?: string): string[] {
  if (preset) return [preset];
  return [`us${symbol}.OQ`, `us${symbol}.N`, `us${symbol}.AM`, `us${symbol}.PS`];
}

export function parseTencentKlines(payload: unknown, code: string, period: "day" | "week"): Candle[] {
  const rows = (payload as { data?: Record<string, Record<string, unknown[]>> })?.data?.[code]?.[period];
  if (!Array.isArray(rows)) return [];
  const candles: Candle[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const time = Date.parse(`${row[0]}T00:00:00Z`);
    const open = Number(row[1]);
    const close = Number(row[2]);
    const high = Number(row[3]);
    const low = Number(row[4]);
    const volume = Number(row[5]);
    if (!Number.isFinite(time) || !Number.isFinite(close) || close <= 0) continue;
    candles.push({
      time,
      open: Number.isFinite(open) ? open : close,
      high: Number.isFinite(high) ? high : close,
      low: Number.isFinite(low) ? low : close,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
    });
  }
  return sortCandles(candles);
}

/** Venue suffix on a kline id. The quote host does not accept it. */
const TENCENT_EXCHANGE_SUFFIX = /\.(?:OQ|N|AM|PS)$/i;

/**
 * Quote id for `qt.gtimg.cn`. Kline ids look like `usAAPL.OQ` or `usSPY.AM`.
 * That host answers those with `v_pv_none_match` and no price. Drop only the
 * venue suffix so `usBRK.B` stays intact.
 */
export function tencentQuoteCode(code: string): string {
  return code.replace(TENCENT_EXCHANGE_SUFFIX, "");
}

/**
 * Quote ids for cached US names. A stored kline id loses its venue suffix.
 * A name that was never given one is still requested as `us` plus the ticker;
 * `qt.gtimg.cn` accepts that and answers with the venue form in the body.
 */
export function equityQuoteIds(items: { symbol: string; preset?: string }[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const symbol = item.symbol.trim().toUpperCase();
    if (!symbol) continue;
    const id = tencentQuoteCode(item.preset?.trim() || `us${symbol}`);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Map a Tencent quote code back onto a watchlist ticker.
 * The body uses the venue form (`JPM.N`, `BRK.B.N`) or the request id (`usJPM`).
 */
export function symbolForTencentQuote(code: string, symbols: readonly string[]): string | undefined {
  const wanted = new Map(symbols.map((symbol) => [symbol.toUpperCase(), symbol]));
  const stripped = tencentQuoteCode(code.trim().toUpperCase());
  if (wanted.has(stripped)) return wanted.get(stripped);
  if (stripped.startsWith("US")) {
    const bare = stripped.slice(2);
    if (wanted.has(bare)) return wanted.get(bare);
  }
  return undefined;
}

export function parseTencentQuote(text: string): TencentQuote | null {
  return parseTencentQuotes(text)[0] ?? null;
}

export function parseTencentQuotes(text: string): TencentQuote[] {
  const quotes: TencentQuote[] = [];
  const pattern = /v_([^=\s]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const fields = match[2].split("~");
    const price = Number(fields[3]);
    const previous = Number(fields[4]);
    let changePercent = Number(fields[32]);
    if (!Number.isFinite(changePercent) && Number.isFinite(price) && Number.isFinite(previous) && previous !== 0) {
      changePercent = ((price - previous) / previous) * 100;
    }
    quotes.push({
      code: (fields[2] || match[1]).toUpperCase(),
      name: fields[1] || undefined,
      price: Number.isFinite(price) && price > 0 ? price : undefined,
      changePercent: Number.isFinite(changePercent) ? changePercent : undefined,
    });
  }
  return quotes;
}

export type TencentMinute = { minute: number; price: number; volume: number };

/**
 * One cash-session minute tape. `date` is `YYYYMMDD` in New York.
 * `volume` is cumulative from the open, not the minute's own print.
 */
export function parseTencentUsMinutes(payload: unknown, code: string): { date: string; minutes: TencentMinute[] } | null {
  const block = (payload as { data?: Record<string, { data?: { date?: unknown; data?: unknown } }> })?.data?.[code];
  const date = String(block?.data?.date ?? "");
  const rows = block?.data?.data;
  if (!/^\d{8}$/.test(date) || !Array.isArray(rows)) return null;
  const minutes: TencentMinute[] = [];
  for (const row of rows) {
    if (typeof row !== "string") continue;
    const [hm, priceText, volumeText] = row.trim().split(/\s+/);
    if (!hm || hm.length !== 4) continue;
    const minute = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(2));
    const price = Number(priceText);
    const volume = Number(volumeText);
    if (!Number.isFinite(minute) || minute < 0 || minute >= 24 * 60) continue;
    if (!Number.isFinite(price) || price <= 0) continue;
    minutes.push({ minute, price, volume: Number.isFinite(volume) && volume > 0 ? volume : 0 });
  }
  return minutes.length ? { date, minutes } : null;
}

export async function fetchTencentUsMinutes(code: string, signal?: AbortSignal): Promise<{ date: string; minutes: TencentMinute[] } | null> {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/UsMinute/query?code=${encodeURIComponent(code)}`;
  const text = await fetchText(url, { source: "tencent", gate: gates.tencent, signal });
  return parseTencentUsMinutes(JSON.parse(text) as unknown, code);
}

export async function fetchTencentKlines(
  code: string,
  period: "day" | "week",
  limit: number,
  signal?: AbortSignal,
): Promise<Candle[]> {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${code},${period},,,${limit},`;
  const text = await fetchText(url, { source: "tencent", gate: gates.tencent, signal });
  const payload = JSON.parse(text) as unknown;
  return parseTencentKlines(payload, code, period);
}

/** Drop remembered kline ids. Tests use this so one case cannot hide the next. */
export function clearTencentCodeCache(): void {
  CODE_CACHE.clear();
}

/** Probe length for suffix lookup. A wrong venue often answers with one latest session. */
const TENCENT_RESOLVE_BARS = 3;

export async function resolveTencentCode(symbol: string, preset: string | undefined, signal?: AbortSignal): Promise<string | null> {
  const cached = CODE_CACHE.get(symbol);
  if (cached !== undefined) return cached;
  let failed = false;
  let best: { code: string; bars: number } | null = null;
  for (const code of knownTencentCode(symbol, preset)) {
    try {
      const candles = await fetchTencentKlines(code, "day", TENCENT_RESOLVE_BARS, signal);
      if (candles.length > (best?.bars ?? 0)) best = { code, bars: candles.length };
      // A full page means this suffix is the listed venue. A one-bar stub is
      // not enough: usJPM.OQ and usIWM.OQ do that while .N / .AM hold history.
      if (candles.length >= TENCENT_RESOLVE_BARS) break;
    } catch (error) {
      if (isAbort(error) || signal?.aborted) throw error;
      failed = true;
    }
  }
  if (best) {
    // Keep a one-bar answer only when every candidate finished. A later 5xx
    // might have been the real venue, and caching the stub would stick.
    if (!failed || best.bars >= 2) CODE_CACHE.set(symbol, best.code);
    return best.code;
  }
  // A timeout or 5xx is not a missing ticker. Caching that miss would keep a
  // custom symbol blank after Tencent recovers.
  if (!failed) CODE_CACHE.set(symbol, null);
  return null;
}

export async function fetchTencentQuotes(codes: string[], signal?: AbortSignal): Promise<TencentQuote[]> {
  const quoteCodes = [...new Set(codes.map(tencentQuoteCode).filter(Boolean))];
  if (!quoteCodes.length) return [];
  const url = `https://qt.gtimg.cn/q=${quoteCodes.join(",")}`;
  const text = await fetchText(url, { source: "tencent", gate: gates.tencent, signal });
  return parseTencentQuotes(text);
}
