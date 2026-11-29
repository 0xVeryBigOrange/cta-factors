import type { Candle } from "../types";

const CASH_OPEN_MINUTE = 9 * 60 + 30;
const CASH_CLOSE_MINUTE = 16 * 60;
const CASH_BLOCK_MINUTES = 4 * 60;
const NY_WALL = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

type NyWall = { year: number; month: number; day: number; minutes: number };

function nyWall(utcMs: number): NyWall {
  const bag: Record<string, string> = {};
  for (const part of NY_WALL.formatToParts(new Date(utcMs))) bag[part.type] = part.value;
  const hour = Number(bag.hour) % 24;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    minutes: hour * 60 + Number(bag.minute),
  };
}

function nyOffset(utcMs: number): number {
  const wall = nyWall(utcMs);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, Math.floor(wall.minutes / 60), wall.minutes % 60);
  return asUtc - utcMs;
}

function nyWallToUtc(year: number, month: number, day: number, minutes: number): number {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const first = guess - nyOffset(guess);
  return guess - nyOffset(first);
}

/**
 * Roll US cash-session hourly bars into two New York blocks:
 * 09:30–13:30 and 13:30–16:00. A 13:00 early-close print stays in the morning block.
 * UTC 4h buckets split the same session as 2+4+1 in winter and 3+4 in summer,
 * so a one-hour fragment is scored as a full 4h bar for half the year.
 * Stamps outside 09:30–16:00 are left out.
 */
export function resampleUsCashSession(candles: Candle[]): Candle[] {
  const sorted = [...candles].sort((a, b) => a.time - b.time);
  const out: Candle[] = [];
  let current: Candle | null = null;
  let bucket = Number.NaN;
  for (const candle of sorted) {
    const wall = nyWall(candle.time);
    if (wall.minutes < CASH_OPEN_MINUTE || wall.minutes >= CASH_CLOSE_MINUTE) continue;
    const block = Math.floor((wall.minutes - CASH_OPEN_MINUTE) / CASH_BLOCK_MINUTES);
    const nextBucket = nyWallToUtc(wall.year, wall.month, wall.day, CASH_OPEN_MINUTE + block * CASH_BLOCK_MINUTES);
    if (!current || nextBucket !== bucket) {
      if (current) out.push(current);
      bucket = nextBucket;
      current = { ...candle, time: nextBucket };
    } else {
      current.high = Math.max(current.high, candle.high);
      current.low = Math.min(current.low, candle.low);
      current.close = candle.close;
      current.volume += candle.volume;
    }
  }
  if (current) out.push(current);
  return out;
}

/** `anchorMs` shifts the bucket grid. Weekly bars use Monday 00:00 UTC. */
export function resample(candles: Candle[], bucketMs: number, anchorMs = 0): Candle[] {
  const sorted = [...candles].sort((a, b) => a.time - b.time);
  const out: Candle[] = [];
  let current: Candle | null = null;
  let bucket = -1;
  for (const candle of sorted) {
    const nextBucket = Math.floor((candle.time - anchorMs) / bucketMs) * bucketMs + anchorMs;
    if (!current || nextBucket !== bucket) {
      if (current) out.push(current);
      bucket = nextBucket;
      current = { ...candle, time: nextBucket };
    } else {
      current.high = Math.max(current.high, candle.high);
      current.low = Math.min(current.low, candle.low);
      current.close = candle.close;
      current.volume += candle.volume;
    }
  }
  if (current) out.push(current);
  return out;
}

export function sortCandles(candles: Candle[]): Candle[] {
  return [...candles].filter((candle) => Number.isFinite(candle.close) && candle.close > 0).sort((a, b) => a.time - b.time);
}
