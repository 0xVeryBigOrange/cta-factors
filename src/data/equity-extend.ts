import type { Candle } from "../types";
import { nyseCashCloseMinute, yahooEarlyCloseHourAlias } from "../../scripts/equity-cache.mjs";
import { nyCashCloseUtc, nyDateKey, nySessionOpenUtc, nyWeekOpenFromInstant } from "./freshness";

/** Source label after a Tencent daily bar is spliced onto the Yahoo cache. */
export const PATCHED_EQUITY_SOURCE = "Yahoo Finance · 腾讯补齐";

/**
 * Identity check on an overlapping session. A split or a different adjustment
 * moves the close by far more than an ordinary revision of the last print.
 */
export const SESSION_CLOSE_TOLERANCE = 0.015;

/** Ignore cent-level noise when deciding whether the last print moved. */
const REVISE_TOLERANCE = 0.0005;

type Dated = { key: string; year: number; month: number; day: number; candle: Candle };

export type SessionPatch = {
  daily: Candle[];
  weekly: Candle[];
  /** Session dates appended or revised, `YYYY-MM-DD`. */
  added: string[];
  /** True when an overlapping session confirmed the two series are the same stock. */
  anchored: boolean;
};

export type HourPatch = {
  hourly: Candle[];
  /** UTC timestamps of hours appended or revised. */
  added: string[];
};

type MinutePrint = { minute: number; price: number; volume: number };

function utcSession(candle: Candle): Omit<Dated, "candle"> | null {
  if (!Number.isFinite(candle.time) || !(candle.close > 0)) return null;
  const date = new Date(candle.time);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  return { key: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, year, month, day };
}

function relativeGap(left: number, right: number): number {
  const scale = Math.abs(right) || 1;
  return Math.abs(left - right) / scale;
}

function sessionCandle(item: Dated, openUtc: number): Candle {
  const close = item.candle.close;
  const open = item.candle.open > 0 ? item.candle.open : close;
  const high = Math.max(item.candle.high > 0 ? item.candle.high : close, open, close);
  const low = Math.min(item.candle.low > 0 ? item.candle.low : close, open, close);
  return {
    time: openUtc,
    open,
    high,
    low,
    close,
    volume: item.candle.volume > 0 ? item.candle.volume : 0,
  };
}

/** A finished session can multiply volume while the last print barely moves. */
const VOLUME_REVISE_TOLERANCE = 0.25;

function moved(before: Candle, after: Candle): boolean {
  const scale = Math.abs(before.close) || 1;
  if (
    Math.abs(before.close - after.close) / scale > REVISE_TOLERANCE ||
    Math.abs(before.high - after.high) / scale > REVISE_TOLERANCE ||
    Math.abs(before.low - after.low) / scale > REVISE_TOLERANCE
  ) {
    return true;
  }
  if (!(before.volume > 0) || !(after.volume > 0)) return false;
  return Math.abs(after.volume - before.volume) / before.volume > VOLUME_REVISE_TOLERANCE;
}

/**
 * Pick a completed overlap day to confirm the two series are the same stock
 * on the same adjustment. Prefer the day before the last bar, so a partial
 * last session can still be revised after the close.
 */
function findAnchor(daily: readonly Candle[], incoming: Map<string, Dated>): { key: string; yahoo: Candle; other: Candle } | null {
  const candidates = daily.length >= 2 ? [daily[daily.length - 2], daily[daily.length - 1]] : [daily[daily.length - 1]];
  for (const bar of candidates) {
    if (!bar || !(bar.close > 0)) continue;
    const key = nyDateKey(bar.time);
    const other = incoming.get(key);
    if (!other) continue;
    if (relativeGap(other.candle.close, bar.close) > SESSION_CLOSE_TOLERANCE) return null;
    return { key, yahoo: bar, other: other.candle };
  }
  return null;
}

function applyWeek(weekly: Candle[], daily: readonly Candle[], weekOpen: number, original: readonly Candle[]): Candle[] {
  const inWeek = daily.filter((bar) => nyWeekOpenFromInstant(bar.time) === weekOpen);
  if (!inWeek.length) return weekly;
  const index = weekly.findIndex((bar) => Math.abs(bar.time - weekOpen) < 60_000);
  if (index < 0) {
    const built: Candle = {
      time: weekOpen,
      open: inWeek[0].open,
      high: Math.max(...inWeek.map((bar) => bar.high)),
      low: Math.min(...inWeek.map((bar) => bar.low)),
      close: inWeek[inWeek.length - 1].close,
      volume: inWeek.reduce((sum, bar) => sum + bar.volume, 0),
    };
    return [...weekly, built].sort((a, b) => a.time - b.time);
  }
  const current = weekly[index];
  let volume = current.volume;
  for (const bar of inWeek) {
    const key = nyDateKey(bar.time);
    const previous = original.find((item) => nyDateKey(item.time) === key);
    volume += previous ? bar.volume - previous.volume : bar.volume;
  }
  const next = weekly.slice();
  next[index] = {
    ...current,
    high: Math.max(current.high, ...inWeek.map((bar) => bar.high)),
    low: Math.min(current.low, ...inWeek.map((bar) => bar.low)),
    close: inWeek[inWeek.length - 1].close,
    volume: Math.max(0, volume),
  };
  return next;
}

/**
 * Splice Tencent daily sessions onto a Yahoo cache.
 * `additions` use UTC midnight of the session date (Tencent's date stamp).
 * Yahoo bars use the cash-session timestamp. A session is inserted only after
 * the open, and a not-yet-closed session is kept only when it is today's.
 * A hole in the middle of the cache is filled too: Yahoo sometimes drops a
 * finished day whose close is still null, and the next session is already on
 * the file. Only the latest cached session is revised; older bars stay as
 * Yahoo wrote them. The overlap close has to match; a gap past the tolerance
 * means the series are not comparable and nothing is changed. Running it
 * again on an already patched series only applies the new delta, including a
 * volume jump after the close when the last print itself barely moved.
 */
export function appendMissingSessions(
  daily: readonly Candle[],
  weekly: readonly Candle[],
  additions: readonly Candle[],
  now = Date.now(),
): SessionPatch {
  const unchanged = (anchored = false): SessionPatch => ({
    daily: daily.slice(),
    weekly: weekly.slice(),
    added: [],
    anchored,
  });
  if (!daily.length || !additions.length) return unchanged();

  const incoming = new Map<string, Dated>();
  for (const candle of additions) {
    const session = utcSession(candle);
    if (!session) continue;
    if (nyseCashCloseMinute(session.year, session.month, session.day) == null) continue;
    incoming.set(session.key, { ...session, candle });
  }
  if (!findAnchor(daily, incoming)) return unchanged();

  const nextDaily = daily.map((bar) => ({ ...bar }));
  const indexByKey = new Map<string, number>();
  nextDaily.forEach((bar, index) => indexByKey.set(nyDateKey(bar.time), index));
  const firstKey = nyDateKey(nextDaily[0].time);
  const lastKey = nyDateKey(nextDaily[nextDaily.length - 1].time);
  const todayKey = nyDateKey(now);
  const added: string[] = [];
  const touched = new Set<number>();

  // Include dates before the last cached bar so a dropped session in the
  // middle can be restored. Do not prepend history from before the cache.
  const keys = [...incoming.keys()].filter((key) => key >= firstKey).sort();
  for (const key of keys) {
    const item = incoming.get(key);
    if (!item) continue;
    const openUtc = nySessionOpenUtc(item.year, item.month, item.day);
    const closeUtc = nyCashCloseUtc(item.year, item.month, item.day);
    if (closeUtc == null || now < openUtc) continue;
    if (now < closeUtc && key !== todayKey) continue;
    const candle = sessionCandle(item, openUtc);
    const index = indexByKey.get(key);
    if (index == null) {
      nextDaily.push(candle);
      indexByKey.set(key, nextDaily.length - 1);
      added.push(key);
      touched.add(nyWeekOpenFromInstant(candle.time));
      continue;
    }
    // Older sessions stay on the Yahoo print. A small Tencent drift there
    // must not rewrite the history the factors already scored.
    if (key < lastKey) continue;
    if (!moved(nextDaily[index], candle)) continue;
    nextDaily[index] = { ...candle, time: nextDaily[index].time };
    added.push(key);
    touched.add(nyWeekOpenFromInstant(nextDaily[index].time));
  }

  if (!added.length) return unchanged(true);
  nextDaily.sort((left, right) => left.time - right.time);
  let nextWeekly = weekly.map((bar) => ({ ...bar }));
  for (const weekOpen of touched) nextWeekly = applyWeek(nextWeekly, nextDaily, weekOpen, daily);
  return { daily: nextDaily, weekly: nextWeekly, added, anchored: true };
}

const OPEN_MINUTE = 9 * 60 + 30;
const HOUR_MS = 60 * 60_000;

/** When a Yahoo hour stops being the bar that was printing at `fetchedAt`. */
function hourEndUtc(barTime: number): number {
  const [year, month, day] = nyDateKey(barTime).split("-").map(Number);
  const close = nyCashCloseUtc(year, month, day);
  if (close == null) return barTime + HOUR_MS;
  if (barTime >= close) return barTime;
  return Math.min(barTime + HOUR_MS, close);
}

function hourMoved(before: Candle, after: Candle): boolean {
  if (moved(before, after)) return true;
  return !(before.volume > 0) && after.volume > 0;
}

/**
 * Roll one Tencent US minute tape into cash-session hours.
 * `date` is `YYYYMMDD`. Each print is `{ minute, price, volume }` where
 * `minute` is minutes from midnight in New York and `volume` is cumulative
 * from the open. Hours open at 09:30, 10:30, … and the 16:00 (or 13:00 early
 * close) print stays on the last hour. Tencent writes the official close and
 * the auction volume on a later minute: usually the next one, and on
 * 2026-12-24 ORCL and PG at the third. Post-close prints stay on the last
 * hour until cumulative volume stops rising, and no later than five minutes
 * after the close. A bucket with fewer than 80% of its minutes is left out.
 * A holiday returns nothing.
 */
export function hoursFromTencentMinutes(date: string, minutes: readonly MinutePrint[]): Candle[] {
  if (!/^\d{8}$/.test(date)) return [];
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(4, 6));
  const day = Number(date.slice(6, 8));
  const closeMinute = nyseCashCloseMinute(year, month, day);
  if (closeMinute == null || closeMinute <= OPEN_MINUTE) return [];

  type Bucket = {
    start: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    prints: number;
  };
  const buckets = new Map<number, Bucket>();
  let previous = 0;
  let closeSettled = false;
  const lastStart = OPEN_MINUTE + Math.floor((closeMinute - 1 - OPEN_MINUTE) / 60) * 60;
  for (const row of minutes) {
    if (!Number.isFinite(row.minute) || !(row.price > 0)) continue;
    if (row.minute < OPEN_MINUTE) continue;
    if (row.minute > closeMinute) {
      if (closeSettled || row.minute > closeMinute + 5) continue;
    }
    const start = row.minute >= closeMinute ? lastStart : OPEN_MINUTE + Math.floor((row.minute - OPEN_MINUTE) / 60) * 60;
    const volume = Number.isFinite(row.volume) ? row.volume : previous;
    const rose = volume > previous;
    const delta = volume >= previous ? volume - previous : 0;
    previous = Math.max(previous, volume);
    if (row.minute > closeMinute && !rose) closeSettled = true;
    const bucket = buckets.get(start);
    if (!bucket) {
      buckets.set(start, {
        start,
        open: row.price,
        high: row.price,
        low: row.price,
        close: row.price,
        volume: delta,
        prints: 1,
      });
      continue;
    }
    bucket.high = Math.max(bucket.high, row.price);
    bucket.low = Math.min(bucket.low, row.price);
    bucket.close = row.price;
    bucket.volume += delta;
    bucket.prints += 1;
  }

  const openUtc = nySessionOpenUtc(year, month, day);
  const candles: Candle[] = [];
  for (const start of [...buckets.keys()].sort((a, b) => a - b)) {
    const bucket = buckets.get(start);
    if (!bucket) continue;
    const span = Math.min(60, closeMinute - start);
    if (bucket.prints < Math.ceil(span * 0.8)) continue;
    const open = bucket.open;
    const close = bucket.close;
    candles.push({
      time: openUtc + (start - OPEN_MINUTE) * 60_000,
      open,
      high: Math.max(bucket.high, open, close),
      low: Math.min(bucket.low, open, close),
      close,
      volume: Math.round(bucket.volume),
    });
  }
  return candles;
}

/**
 * Splice completed Tencent hours onto a Yahoo 1h series.
 * A finished overlap hour has to match within the daily tolerance. A miss
 * means the tape is a different adjustment and nothing is changed. `trusted`
 * is set when the daily anchor already matched, so a session with no overlapping
 * hour can still be appended. Only the tail hour is revised, and only when
 * `fetchedAt` falls inside it. Earlier hours keep Yahoo's high and low.
 * An hour is appended only after it has ended (the last hour ends at the cash close).
 * Yahoo's half-day hour is often stamped at 13:00 while the minute tape opens
 * it at 12:30. Those two stamps are the same hour. A finished half-day tail is
 * replaced from the tape even when the cache was fetched after the close.
 */
function hourTapeTime(barTime: number): number {
  return yahooEarlyCloseHourAlias(barTime) ?? barTime;
}

function isEarlyCloseLastHour(barTime: number): boolean {
  if (yahooEarlyCloseHourAlias(barTime) != null) return true;
  return yahooEarlyCloseHourAlias(barTime + 30 * 60_000) === barTime;
}

export function appendMissingHours(
  hourly: readonly Candle[],
  additions: readonly Candle[],
  now = Date.now(),
  fetchedAt = 0,
  trusted = false,
): HourPatch {
  const unchanged = (): HourPatch => ({ hourly: hourly.slice(), added: [] });
  if (!hourly.length || !additions.length) return unchanged();
  const byTime = new Map<number, Candle>();
  for (const bar of additions) {
    if (!Number.isFinite(bar.time) || !(bar.close > 0)) continue;
    byTime.set(bar.time, bar);
  }
  if (!byTime.size) return unchanged();

  let matched = false;
  for (let index = hourly.length - 1; index >= 0; index -= 1) {
    const bar = hourly[index];
    const other = byTime.get(hourTapeTime(bar.time));
    if (!other) continue;
    if (fetchedAt > 0 && fetchedAt < hourEndUtc(hourTapeTime(bar.time))) continue;
    // A zero-volume half-day print is not a finished Yahoo hour. Check the
    // previous overlap instead of rejecting the tape on that close.
    if (!(bar.volume > 0) && isEarlyCloseLastHour(bar.time)) continue;
    if (relativeGap(other.close, bar.close) > SESSION_CLOSE_TOLERANCE) return unchanged();
    matched = true;
    break;
  }
  if (!matched && !trusted) return unchanged();

  const next = hourly.map((bar) => ({ ...bar }));
  const added: string[] = [];
  const last = next[next.length - 1];
  const tapeTime = hourTapeTime(last.time);
  const tail = byTime.get(tapeTime);
  const tailEnd = hourEndUtc(tapeTime);
  const wasPartial = fetchedAt > 0 && fetchedAt < tailEnd;
  const emptyTail = !(last.volume > 0);
  const halfDayTail = isEarlyCloseLastHour(tapeTime);
  if (
    tail &&
    now >= tailEnd &&
    (halfDayTail || ((wasPartial || emptyTail || tapeTime !== last.time) && hourMoved(last, tail)))
  ) {
    next[next.length - 1] = { ...tail, time: tapeTime };
    added.push(new Date(tapeTime).toISOString());
  }
  const lastTime = next[next.length - 1].time;
  const later = [...byTime.values()].filter((bar) => bar.time > lastTime).sort((a, b) => a.time - b.time);
  for (const bar of later) {
    if (now < hourEndUtc(bar.time)) continue;
    next.push({ ...bar });
    added.push(new Date(bar.time).toISOString());
  }
  if (!added.length) return unchanged();
  return { hourly: next, added };
}
