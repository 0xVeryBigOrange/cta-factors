import type { Timeframe } from "../types";
import { nyseCashCloseMinute } from "../../scripts/equity-cache.mjs";

/** While the cash session is open, a cache older than 4 hours is stale. */
export const EQUITY_OPEN_STALE_MS = 4 * 60 * 60 * 1000;
/** After the cash close, wait long enough for an on-time refresh before warning. */
export const EQUITY_CLOSE_GRACE_MS = 90 * 60 * 1000;

const OPEN_MINUTE = 9 * 60 + 30;
const CLOSE_MINUTE = 16 * 60;
const INTRADAY = new Set<Timeframe>(["5m", "15m", "30m", "1h", "4h"]);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type CacheFreshness = {
  /** Oldest Yahoo series timestamp used for the label and the age check. */
  fetchedAt: number;
  stale: boolean;
  ageMs: number;
  /** Set when the oldest and newest Yahoo series differ, so the label is the early one. */
  mixed: boolean;
  message: string | null;
};

type YahooSnap = {
  timeframe: Timeframe;
  source?: string;
  cacheFetchedAt?: number;
  latestBar?: number;
};

type Civil = { year: number; month: number; day: number; weekday: number; minutes: number };

function nyParts(utcMs: number): Civil {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(utcMs))) bag[part.type] = part.value;
  const hour = Number(bag.hour) % 24;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    weekday: WEEKDAYS.indexOf(bag.weekday),
    minutes: hour * 60 + Number(bag.minute),
  };
}

/** Milliseconds to add to UTC to get America/New_York wall time. */
function nyOffset(utcMs: number): number {
  const parts = nyParts(utcMs);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, Math.floor(parts.minutes / 60), parts.minutes % 60);
  return asUtc - utcMs;
}

function nyCivilToUtc(year: number, month: number, day: number, minutes: number): number {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const first = guess - nyOffset(guess);
  const second = guess - nyOffset(first);
  return second;
}

function previousDate(year: number, month: number, day: number): { year: number; month: number; day: number } {
  const prev = new Date(Date.UTC(year, month - 1, day, 12) - 24 * 60 * 60 * 1000);
  return { year: prev.getUTCFullYear(), month: prev.getUTCMonth() + 1, day: prev.getUTCDate() };
}

/**
 * Most recent NYSE cash close already in the past, as UTC ms.
 * Regular days use 16:00 America/New_York. Published early closes use 13:00.
 * Full holidays are skipped. Dates after 2028 follow the weekday schedule.
 */
export function lastRegularClose(now: number): number {
  const parts = nyParts(now);
  let date = { year: parts.year, month: parts.month, day: parts.day };
  for (let guard = 0; guard < 14; guard += 1) {
    const closeMinute = nyseCashCloseMinute(date.year, date.month, date.day);
    if (closeMinute != null) {
      const close = nyCivilToUtc(date.year, date.month, date.day, closeMinute);
      if (close <= now) return close;
    }
    date = previousDate(date.year, date.month, date.day);
  }
  return nyCivilToUtc(parts.year, parts.month, parts.day, CLOSE_MINUTE);
}

export function formatCacheAge(ageMs: number): string {
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`;
}

function finite(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** America/New_York calendar date for an instant, `YYYY-MM-DD`. */
export function nyDateKey(utcMs: number): string {
  const parts = nyParts(utcMs);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** 09:30 America/New_York on a civil date, as UTC ms. */
export function nySessionOpenUtc(year: number, month: number, day: number): number {
  return nyCivilToUtc(year, month, day, OPEN_MINUTE);
}

/** Cash close on a civil date, or null when the NYSE is shut that day. */
export function nyCashCloseUtc(year: number, month: number, day: number): number | null {
  const closeMinute = nyseCashCloseMinute(year, month, day);
  if (closeMinute == null) return null;
  return nyCivilToUtc(year, month, day, closeMinute);
}

/** Monday 00:00 America/New_York of the week that contains this civil date. */
export function nyWeekOpenUtc(year: number, month: number, day: number): number {
  const noon = Date.UTC(year, month - 1, day, 12);
  const weekday = new Date(noon).getUTCDay();
  const back = weekday === 0 ? 6 : weekday - 1;
  const monday = new Date(noon - back * 24 * 60 * 60 * 1000);
  return nyCivilToUtc(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate(), 0);
}

/** Monday 00:00 America/New_York of the week that contains this instant. */
export function nyWeekOpenFromInstant(utcMs: number): number {
  const parts = nyParts(utcMs);
  return nyWeekOpenUtc(parts.year, parts.month, parts.day);
}

function dailyCoversSession(latestDailyBar: number | undefined, now: number, sessionOpen: boolean): boolean {
  if (!finite(latestDailyBar)) return false;
  if (sessionOpen) return nyDateKey(latestDailyBar) === nyDateKey(now);
  return nyDateKey(latestDailyBar) >= nyDateKey(lastRegularClose(now));
}

/**
 * Decide whether a published Yahoo equity cache is too old to treat as current.
 * The cash session is 09:30–16:00 America/New_York on weekdays, except published
 * full holidays (no session) and 13:00 early closes. `fetchedAt` should be the
 * oldest series in the file. `latestDailyBar` is the last daily candle. When that
 * bar already falls on the current session, the warning talks about intraday
 * only, because the daily bar may have been filled in the browser.
 */
export function equityCacheFreshness(
  fetchedAt: number,
  now = Date.now(),
  latestIntradayBar?: number,
  latestDailyBar?: number,
  hourlyFilled = false,
): { stale: boolean; ageMs: number; message: string | null } {
  if (!finite(fetchedAt)) return { stale: false, ageMs: Number.NaN, message: null };
  const ageMs = Math.max(0, now - fetchedAt);
  const parts = nyParts(now);
  const closeMinute = nyseCashCloseMinute(parts.year, parts.month, parts.day);
  const sessionOpen = closeMinute != null && parts.minutes >= OPEN_MINUTE && parts.minutes < closeMinute;
  const openUtc = nyCivilToUtc(parts.year, parts.month, parts.day, OPEN_MINUTE);
  const barsBeforeOpen = finite(latestIntradayBar) && latestIntradayBar < openUtc;
  const age = formatCacheAge(ageMs);
  const covered = dailyCoversSession(latestDailyBar, now, sessionOpen);
  if (sessionOpen && barsBeforeOpen && (parts.minutes - OPEN_MINUTE >= 45 || ageMs > EQUITY_OPEN_STALE_MS)) {
    return {
      stale: true,
      ageMs,
      message: covered
        ? hourlyFilled
          ? `美股盘中 K 线仍停在上一交易日（缓存已 ${age}）。日线和已结束的小时已补上，5分到30分还按旧缓存。报价可以更新。`
          : `美股盘中 K 线仍停在上一交易日（缓存已 ${age}）。日线已含今天，短周期因子还按旧缓存。报价可以更新。`
        : `美股盘中 K 线仍停在上一交易日（缓存已 ${age}），今天的走势还没写进因子。报价可以更新。`,
    };
  }
  if (sessionOpen && ageMs > EQUITY_OPEN_STALE_MS) {
    return {
      stale: true,
      ageMs,
      message: covered
        ? hourlyFilled
          ? `美股 K 线缓存已 ${age}，5分到30分可能滞后。日线和已结束的小时线已补上。报价可以更新。`
          : `美股 K 线缓存已 ${age}，短周期因子可能滞后。日线已是今天的。报价可以更新。`
        : `美股 K 线缓存已 ${age}，盘中因子可能滞后。报价可以更新，因子仍按这份缓存计算。`,
    };
  }
  const close = lastRegularClose(now);
  if (!sessionOpen && now >= close + EQUITY_CLOSE_GRACE_MS && fetchedAt < close) {
    return {
      stale: true,
      ageMs,
      message: covered
        ? hourlyFilled
          ? `盘中 K 线仍早于最近收盘（已 ${age}）。日线和 1 小时已补到这个交易日，5分到30分还按旧缓存。报价可以更新。`
          : `盘中 K 线仍早于最近收盘（已 ${age}）。日线已补到这个交易日，5分到4小时还按旧缓存。报价可以更新。`
        : `美股 K 线缓存早于最近一次收盘（已 ${age}），收盘段还没写进因子。报价可以更新。`,
    };
  }
  return { stale: false, ageMs, message: null };
}

/** Oldest Yahoo cache time across ready series, plus whether that cache is stale. */
export function yahooCacheStatus(entries: YahooSnap[], now = Date.now()): CacheFreshness | null {
  const yahoo = entries.filter((entry) => entry.source?.includes("Yahoo Finance") && finite(entry.cacheFetchedAt));
  if (!yahoo.length) return null;
  const times = yahoo.map((entry) => entry.cacheFetchedAt as number);
  const fetchedAt = Math.min(...times);
  const newest = Math.max(...times);
  let latestIntradayBar: number | undefined;
  let latestDailyBar: number | undefined;
  for (const entry of yahoo) {
    if (!finite(entry.latestBar)) continue;
    if (entry.timeframe === "1d") {
      latestDailyBar = latestDailyBar == null ? entry.latestBar : Math.max(latestDailyBar, entry.latestBar);
    }
    if (!INTRADAY.has(entry.timeframe)) continue;
    latestIntradayBar = latestIntradayBar == null ? entry.latestBar : Math.max(latestIntradayBar, entry.latestBar);
  }
  const close = lastRegularClose(now);
  const hourlyFilled = yahoo.some(
    (entry) =>
      (entry.timeframe === "1h" || entry.timeframe === "4h") &&
      !!entry.source?.includes("腾讯") &&
      finite(entry.latestBar) &&
      nyDateKey(entry.latestBar) >= nyDateKey(close),
  );
  const freshness = equityCacheFreshness(fetchedAt, now, latestIntradayBar, latestDailyBar, hourlyFilled);
  return { ...freshness, fetchedAt, mixed: newest - fetchedAt > 15 * 60 * 1000 };
}
