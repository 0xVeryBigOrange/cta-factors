import type { Candle } from "../types";
import { nyseCashCloseMinute } from "../../scripts/equity-cache.mjs";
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
};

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
 * Yahoo bars use the cash-session timestamp. A session is appended only after
 * the open, and a not-yet-closed session is kept only when it is today's.
 * The overlap close has to match; a gap past the tolerance means the series
 * are not comparable and nothing is changed. Running it again on an already
 * patched series only applies the new delta, including a volume jump after
 * the close when the last print itself barely moved.
 */
export function appendMissingSessions(
  daily: readonly Candle[],
  weekly: readonly Candle[],
  additions: readonly Candle[],
  now = Date.now(),
): SessionPatch {
  const unchanged = (): SessionPatch => ({ daily: daily.slice(), weekly: weekly.slice(), added: [] });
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
  const lastKey = nyDateKey(nextDaily[nextDaily.length - 1].time);
  const todayKey = nyDateKey(now);
  const added: string[] = [];
  const touched = new Set<number>();

  const keys = [...incoming.keys()].filter((key) => key >= lastKey).sort();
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
    if (!moved(nextDaily[index], candle)) continue;
    nextDaily[index] = { ...candle, time: nextDaily[index].time };
    added.push(key);
    touched.add(nyWeekOpenFromInstant(nextDaily[index].time));
  }

  if (!added.length) return unchanged();
  let nextWeekly = weekly.map((bar) => ({ ...bar }));
  for (const weekOpen of touched) nextWeekly = applyWeek(nextWeekly, nextDaily, weekOpen, daily);
  return { daily: nextDaily, weekly: nextWeekly, added };
}
