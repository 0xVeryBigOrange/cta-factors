export const PUBLISHED_EQUITY_BASE = "https://0xverybigorange.github.io/cta-factors/data/equities";

export function publishedEquityUrl(symbol) {
  return `${PUBLISHED_EQUITY_BASE}/${encodeURIComponent(symbol)}.json`;
}

export function usableSeries(series) {
  if (!series || typeof series !== "object") return false;
  return Object.values(series).some((rows) => Array.isArray(rows) && rows.length > 0);
}

export function acceptPublishedEquity(file, symbol) {
  if (!file || typeof file !== "object") return null;
  if (file.symbol !== symbol || file.source !== "yahoo") return null;
  if (!usableSeries(file.series)) return null;
  return file;
}

function finiteStamp(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** When this series was fetched. Explicit per-series stamps win over the file timestamp. */
export function seriesStamp(file, key) {
  return finiteStamp(file?.seriesFetchedAt?.[key]) ?? finiteStamp(file?.fetchedAt);
}

/**
 * Retry a Yahoo chart GET while attempts remain.
 * Timeouts are not retried: the caller already walks a shorter range.
 */
export function yahooShouldRetry(status, errorName, attempt, limit = 3) {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= limit - 1) return false;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  return errorName === "TypeError";
}

/** Fill missing timeframes from the previous publish. A fresh series always wins. */
export function mergeEquityFile(fresh, previous) {
  const series = { ...(fresh?.series ?? {}) };
  const filled = [];
  const prior = previous && previous.symbol === fresh?.symbol ? previous.series : null;
  if (prior && typeof prior === "object") {
    for (const [key, rows] of Object.entries(prior)) {
      const current = series[key];
      if ((!Array.isArray(current) || current.length === 0) && Array.isArray(rows) && rows.length > 0) {
        series[key] = rows;
        filled.push(key);
      }
    }
  }
  const seriesFetchedAt = {};
  for (const key of Object.keys(series)) {
    const rows = series[key];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const stamp = filled.includes(key) ? seriesStamp(previous, key) : seriesStamp(fresh, key);
    if (stamp != null) seriesFetchedAt[key] = stamp;
  }
  const freshBars = usableSeries(fresh?.series);
  const file = {
    symbol: fresh.symbol,
    source: "yahoo",
    fetchedAt: !freshBars && previous?.fetchedAt ? previous.fetchedAt : fresh.fetchedAt,
    seriesFetchedAt,
    series,
  };
  const name = fresh.name || previous?.name;
  const price = fresh.price ?? previous?.price;
  const changePercent = fresh.changePercent ?? previous?.changePercent;
  if (name) file.name = name;
  if (price != null) file.price = price;
  if (changePercent != null) file.changePercent = changePercent;
  return { file, filled };
}

const SPLIT_WEEK_MS = 6 * 24 * 60 * 60 * 1000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CLOSE_MINUTE = 16 * 60;
const EARLY_CLOSE_MINUTE = 13 * 60;
const INTERVAL_MS = {
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "60m": 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000,
  "1wk": 7 * 24 * 60 * 60_000,
};

/**
 * NYSE full closures, America/New_York dates. freshness.ts uses this list.
 * Source: https://www.nyse.com/markets/hours-calendars (2026–2028).
 * January 1, 2028 falls on Saturday and is not observed.
 */
const NYSE_CLOSED = new Set([
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
  "2027-01-01",
  "2027-01-18",
  "2027-02-15",
  "2027-03-26",
  "2027-05-31",
  "2027-06-18",
  "2027-07-05",
  "2027-09-06",
  "2027-11-25",
  "2027-12-24",
  "2028-01-17",
  "2028-02-21",
  "2028-04-14",
  "2028-05-29",
  "2028-06-19",
  "2028-07-04",
  "2028-09-04",
  "2028-11-23",
  "2028-12-25",
]);

/** Published 13:00 America/New_York early closes for 2026–2028. */
const NYSE_EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"]);

const NY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nyParts(utcMs) {
  const bag = {};
  for (const part of NY.formatToParts(new Date(utcMs))) bag[part.type] = part.value;
  const hour = Number(bag.hour) % 24;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    weekday: WEEKDAYS.indexOf(bag.weekday),
    minutes: hour * 60 + Number(bag.minute),
  };
}

function dateKey(year, month, day) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Milliseconds to add to UTC to get America/New_York wall time. */
function nyOffset(utcMs) {
  const parts = nyParts(utcMs);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, Math.floor(parts.minutes / 60), parts.minutes % 60);
  return asUtc - utcMs;
}

function nyCivilToUtc(year, month, day, minutes) {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const first = guess - nyOffset(guess);
  return guess - nyOffset(first);
}

/** Cash close in minutes from midnight, or null when the NYSE cash market is shut. */
export function nyseCashCloseMinute(year, month, day) {
  const weekday = new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
  if (weekday === 0 || weekday === 6) return null;
  const key = dateKey(year, month, day);
  if (NYSE_CLOSED.has(key)) return null;
  if (NYSE_EARLY_CLOSE.has(key)) return EARLY_CLOSE_MINUTE;
  return CLOSE_MINUTE;
}

/**
 * Yahoo stamps the half-day 12:30–13:00 hour at 13:00. Tencent and the cash
 * grid open that hour at 12:30. Returns the 12:30 open, or null when `utcMs`
 * is not that restamped close.
 */
export function yahooEarlyCloseHourAlias(utcMs) {
  if (!Number.isFinite(utcMs)) return null;
  const parts = nyParts(utcMs);
  if (nyseCashCloseMinute(parts.year, parts.month, parts.day) !== EARLY_CLOSE_MINUTE) return null;
  if (parts.minutes !== EARLY_CLOSE_MINUTE) return null;
  return nyCivilToUtc(parts.year, parts.month, parts.day, EARLY_CLOSE_MINUTE - 30);
}

/** Monday 00:00 America/New_York, which is where Yahoo stamps a weekly bar. */
function isYahooWeekOpen(utcMs) {
  const parts = nyParts(utcMs);
  return parts.weekday === 1 && parts.minutes === 0;
}

/**
 * Yahoo leaves a quote on the cash close (16:00, or 13:00 on a published
 * early close). The quote is often volume 0, but on 2026-12-24 half the
 * universe kept a 13:00 bar whose volume was the closing auction. On
 * 5m/15m/30m that stamp is not a real interval: the cash session has already
 * ended. The bar can sit one step after the last trade, or further out when
 * the bars in between have a null open and were already skipped. Once the
 * next session is appended it is no longer the final row, so a tail-only
 * check keeps it.
 * The early-close 1h bar is different: the last hour is restamped onto 13:00
 * and the gap is longer than one hour. That bar stays.
 */
function isSessionCloseQuote(prev, bar, interval) {
  if (!(bar.time > prev.time)) return false;
  const wall = nyParts(bar.time);
  const closeMinute = nyseCashCloseMinute(wall.year, wall.month, wall.day);
  if (closeMinute == null || wall.minutes < closeMinute) return false;
  const step = INTERVAL_MS[interval];
  if (!step) return false;
  const hourly = interval === "1h" || interval === "60m";
  if (hourly && bar.time - prev.time > step + 60_000) return false;
  return true;
}

function sameNyDay(leftMs, rightMs) {
  const left = nyParts(leftMs);
  const right = nyParts(rightMs);
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

/** Fold a close-stamped auction print into the last real bar of that session. */
function foldCloseAuction(prev, bar) {
  if (bar.high != null && bar.high > prev.high) prev.high = bar.high;
  if (bar.low != null && bar.low < prev.low) prev.low = bar.low;
  if (bar.close != null && bar.close > 0) {
    prev.close = bar.close;
    if (bar.close > prev.high) prev.high = bar.close;
    if (bar.close < prev.low) prev.low = bar.close;
  }
  if (bar.volume > 0) prev.volume += bar.volume;
}

function stripSessionCloseQuotes(points, interval) {
  // Daily bars open at 09:30 and a split weekly bar can be stamped at 16:00.
  // Close-quote stripping is only for the cash-session intraday grid.
  const intraday = interval === "5m" || interval === "15m" || interval === "30m" || interval === "1h" || interval === "60m";
  if (!intraday || points.length < 2) return null;
  const kept = [];
  let tail = null;
  for (let i = 0; i < points.length; i++) {
    const bar = points[i];
    const prev = kept[kept.length - 1];
    if (prev && isSessionCloseQuote(prev, bar, interval)) {
      const isTail = i === points.length - 1;
      // A zero-volume quote is only a price. The closing auction is real
      // volume stamped on the close, so it belongs on the last traded bar.
      if (bar.volume > 0 && sameNyDay(prev.time, bar.time)) {
        foldCloseAuction(prev, bar);
      } else if (!isTail && prev.close == null && bar.close != null && bar.close > 0) {
        prev.close = bar.close;
        if (bar.close > prev.high) prev.high = bar.close;
        if (bar.close < prev.low) prev.low = bar.close;
      }
      if (isTail) tail = bar;
      continue;
    }
    kept.push(bar);
  }
  points.splice(0, points.length, ...kept);
  return tail;
}

function isFlatPrint(bar) {
  return bar.volume === 0 && bar.close != null && bar.open === bar.high && bar.high === bar.low && bar.low === bar.close;
}

/**
 * Repair a Yahoo chart series before it is stored or drawn.
 * After the cash close Yahoo often nulls the daily close, appends a zero-volume
 * print of the last price (flat, or with a high/low and stamped at 16:00 or a
 * 13:00 early close), and leaves the current session as its own weekly bar
 * stamped at the quote time instead of folding it into Monday's candle.
 * On a half day the 13:00 stamp can also carry the closing-auction volume;
 * that print is folded into the last real bar of the same session and then
 * dropped. The close print stays in the history after the next session
 * arrives; those older prints are removed on the same rule as a trailing one.
 * Rows are chronological `[time, open, high, low, close, volume]`; close may be null.
 */
export function normalizeYahooBars(rows, interval, regularMarketPrice) {
  const points = [];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const time = finiteNumber(row[0]);
      const open = finiteNumber(row[1]);
      if (time == null || open == null || open <= 0) continue;
      const close = finiteNumber(row[4]);
      const high = finiteNumber(row[2]);
      const low = finiteNumber(row[3]);
      points.push({
        time,
        open,
        high: high ?? Math.max(open, close ?? open),
        low: low ?? Math.min(open, close ?? open),
        close,
        volume: finiteNumber(row[5]) ?? 0,
      });
    }
  }
  if (!points.length) return [];

  let printPrice = null;
  if (isFlatPrint(points[points.length - 1])) {
    printPrice = points.pop().close;
  }
  if (points.length) {
    const ranged = stripSessionCloseQuotes(points, interval);
    if (printPrice == null && ranged?.close != null) printPrice = ranged.close;
  }
  if (!points.length) return [];

  const fill = finiteNumber(regularMarketPrice) ?? printPrice;
  const last = points[points.length - 1];
  if (last.close == null && fill != null && fill > 0) {
    last.close = fill;
    if (fill > last.high) last.high = fill;
    if (fill < last.low) last.low = fill;
  }

  if ((interval === "1w" || interval === "1wk") && points.length >= 2) {
    const prev = points[points.length - 2];
    const curr = points[points.length - 1];
    const splitWeek = curr.close != null && curr.time > prev.time && curr.time - prev.time < SPLIT_WEEK_MS;
    if (splitWeek && !isYahooWeekOpen(curr.time)) {
      prev.high = Math.max(prev.high, curr.high);
      prev.low = Math.min(prev.low, curr.low);
      prev.close = curr.close;
      prev.volume += curr.volume;
      points.pop();
    }
  }

  const out = [];
  for (const bar of points) {
    if (bar.close == null || bar.close <= 0) continue;
    out.push([bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume]);
  }
  return out;
}

/**
 * Scale a finished session's intraday volume down to the official daily volume
 * when the intraday bars sum to more than 1.5× that day.
 * Yahoo sometimes prints a few tiny-range bars at 30–100× the neighboring
 * volume. On 2026-12-01 the 5m/15m/30m/1h sums were 2×–10× the daily total
 * (QQQ 9.6×, NVDA 5.6×, SPY 2.0×) while the daily print itself looked normal.
 * Ordinary sessions in a 60-day sample of liquid names sit nearer 0.7–1.3×,
 * so a completed day under 1.5× is left alone. The open session is not scaled:
 * the daily total is still incomplete. A session whose last bar ends before
 * the cash close is the same case after the clock has moved on. The daily
 * volume in that file is the midday print, and scaling to it would shrink the
 * morning. Scaling keeps each bar's share of the session, so a volume-weighted
 * price inside the day does not move.
 */
const SESSION_VOLUME_EXCESS = 1.5;
const HOUR_MS = 60 * 60_000;
/**
 * A 5m, 15m, or 30m bar cannot print more than the hour that contains it.
 * 1.5× leaves ordinary Yahoo mismatches alone. The prints that fail this are
 * several times the hour, on a range of a few cents.
 */
const HOUR_VOLUME_EXCESS = 1.5;
const CHILD_KEYS = ["5m", "15m", "30m"];
const VOLUME_KEYS = ["5m", "15m", "30m", "1h"];

function scaleClosedSessions(rows, dailyVolume, interval, now) {
  const step = INTERVAL_MS[interval];
  if (!step || !Array.isArray(rows) || rows.length === 0) return rows;
  const groups = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null) continue;
    const parts = nyParts(time);
    const key = dateKey(parts.year, parts.month, parts.day);
    let group = groups.get(key);
    if (!group) {
      const closeMinute = nyseCashCloseMinute(parts.year, parts.month, parts.day);
      group = {
        indexes: [],
        closeUtc: closeMinute == null ? null : nyCivilToUtc(parts.year, parts.month, parts.day, closeMinute),
      };
      groups.set(key, group);
    }
    group.indexes.push(index);
  }
  let next = null;
  for (const [key, group] of groups) {
    if (group.closeUtc == null || now < group.closeUtc) continue;
    let lastTime = 0;
    for (const index of group.indexes) {
      const time = finiteNumber(rows[index][0]);
      if (time != null && time > lastTime) lastTime = time;
    }
    // Last bar ends before the close, so this file was saved mid-session.
    if (!(lastTime > 0) || lastTime + step < group.closeUtc) continue;
    const official = dailyVolume.get(key);
    if (official == null || !(official > 0)) continue;
    let sum = 0;
    for (const index of group.indexes) sum += Math.max(0, finiteNumber(rows[index][5]) ?? 0);
    if (!(sum > official * SESSION_VOLUME_EXCESS)) continue;
    const scale = official / sum;
    if (!next) next = rows.slice();
    for (const index of group.indexes) {
      const row = next[index];
      const volume = Math.max(0, finiteNumber(row[5]) ?? 0);
      const scaled = Math.round(volume * scale);
      if (scaled === row[5]) continue;
      const copy = row.slice();
      copy[5] = scaled;
      next[index] = copy;
    }
  }
  return next ?? rows;
}

function hourParents(rows) {
  const hours = [];
  if (!Array.isArray(rows)) return hours;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    const volume = finiteNumber(row[5]);
    if (time == null || volume == null || volume <= 0) continue;
    hours.push({ time, volume });
  }
  hours.sort((a, b) => a.time - b.time);
  return hours;
}

/** Latest positive-volume hour that has already ended and still contains `time`. */
function parentHour(hours, time, now) {
  let lo = 0;
  let hi = hours.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (hours[mid].time <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const hour = hours[found];
  if (time >= hour.time + HOUR_MS || now < hour.time + HOUR_MS) return null;
  return hour;
}

/**
 * Rewrite a short bar that prints more than 1.5× the hour containing it.
 * Proportional daily scaling keeps that bar's share, and the day's sum often
 * stays under 1.5× the daily total, so the print survives. On 2026-12-03 the
 * AAPL 13:10 5m bar was 18.2M shares against a 2.0M 12:30 hour (8.9×). The
 * 15m and 30m bars carried the same print; the 1h bar did not. The day's 5m
 * sum was 1.31× the daily volume, under the session cap.
 * The bar is set to the volume that hour has left after the other short bars.
 * An hour that has not ended is left alone, and a zero-volume hour (the
 * early-close restamp) is not a parent.
 */
function trimBarsAboveHour(rows, hours, now) {
  if (!hours.length || !Array.isArray(rows) || rows.length === 0) return rows;
  const groups = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null) continue;
    const hour = parentHour(hours, time, now);
    if (!hour) continue;
    let group = groups.get(hour);
    if (!group) {
      group = { hour, indexes: [] };
      groups.set(hour, group);
    }
    group.indexes.push(index);
  }
  let next = null;
  for (const group of groups.values()) {
    const limit = group.hour.volume * HOUR_VOLUME_EXCESS;
    const offending = [];
    let plausible = 0;
    for (const index of group.indexes) {
      const volume = Math.max(0, finiteNumber(rows[index][5]) ?? 0);
      if (volume > limit) offending.push({ index, volume });
      else plausible += volume;
    }
    if (!offending.length) continue;
    const residual = Math.max(0, Math.round(group.hour.volume - plausible));
    const total = offending.reduce((sum, item) => sum + item.volume, 0);
    if (!next) next = rows.slice();
    let assigned = 0;
    offending.forEach((item, ordinal) => {
      const volume =
        ordinal === offending.length - 1
          ? Math.max(0, residual - assigned)
          : total > 0
            ? Math.round((residual * item.volume) / total)
            : 0;
      assigned += volume;
      const copy = next[item.index].slice();
      copy[5] = volume;
      next[item.index] = copy;
    });
  }
  return next ?? rows;
}

function trimSeriesToHours(series, now) {
  const hours = hourParents(series["1h"]);
  if (!hours.length) return series;
  let next = null;
  for (const key of CHILD_KEYS) {
    const rows = series[key];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const fixed = trimBarsAboveHour(rows, hours, now);
    if (fixed !== rows) {
      if (!next) next = { ...series };
      next[key] = fixed;
    }
  }
  return next ?? series;
}

function scaleSeriesToDaily(series, now) {
  const daily = series["1d"];
  if (!Array.isArray(daily) || daily.length === 0) return series;
  const dailyVolume = new Map();
  for (const row of daily) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    const volume = finiteNumber(row[5]);
    if (time == null || volume == null || volume <= 0) continue;
    const parts = nyParts(time);
    dailyVolume.set(dateKey(parts.year, parts.month, parts.day), volume);
  }
  if (dailyVolume.size === 0) return series;
  let next = null;
  for (const key of VOLUME_KEYS) {
    const rows = series[key];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const fixed = scaleClosedSessions(rows, dailyVolume, key, now);
    if (fixed !== rows) {
      if (!next) next = { ...series };
      next[key] = fixed;
    }
  }
  return next ?? series;
}

const CHILD_VOLUME_KEYS = ["30m", "15m", "5m"];

function childStepMs(key) {
  if (key === "30m") return 30 * 60_000;
  if (key === "15m") return 15 * 60_000;
  if (key === "5m") return 5 * 60_000;
  return 0;
}

/**
 * How many child bars belong in a cash hour. The 15:30 hour ends at 16:00, so
 * it holds one 30-minute bar, not two. After the early-close hour is restamped
 * to 12:30, that half hour holds one 30-minute bar, two 15-minute bars, or six
 * 5-minute bars.
 */
function expectedChildCount(openMinute, closeMinute, stepMs) {
  const stepMin = stepMs / 60_000;
  if (!(stepMin > 0)) return 0;
  let count = 0;
  for (let minute = openMinute; minute < openMinute + 60; minute += stepMin) {
    if (closeMinute != null && minute >= closeMinute) break;
    count += 1;
  }
  return count;
}

function hourCloseUtc(hourTime) {
  const wall = nyParts(hourTime);
  const closeMinute = nyseCashCloseMinute(wall.year, wall.month, wall.day);
  if (closeMinute == null) return hourTime + HOUR_MS;
  const closeUtc = nyCivilToUtc(wall.year, wall.month, wall.day, closeMinute);
  if (hourTime >= closeUtc) return hourTime;
  return Math.min(hourTime + HOUR_MS, closeUtc);
}

function rowsInHour(rows, hourTime, endUtc) {
  const found = [];
  if (!Array.isArray(rows)) return found;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null || time < hourTime || time >= endUtc) continue;
    found.push(row);
  }
  return found;
}

function sessionHasFiveMinute(series, hourTime) {
  const rows = series["5m"];
  if (!Array.isArray(rows) || rows.length === 0) return false;
  const day = nyParts(hourTime);
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null) continue;
    const parts = nyParts(time);
    if (parts.year === day.year && parts.month === day.month && parts.day === day.day) return true;
  }
  return false;
}

/**
 * On a half day Yahoo sometimes leaves 12:50 and 12:55 empty. The 15-minute
 * and 30-minute bars then stop at 12:45 as well. Filling the 12:30 hour from
 * that short grid would freeze an unfinished close. When the 5-minute day is
 * still in the file, require the 12:55 bar before trusting the children.
 */
function earlyCloseChildrenUsable(series, hourTime) {
  const wall = nyParts(hourTime);
  if (nyseCashCloseMinute(wall.year, wall.month, wall.day) !== EARLY_CLOSE_MINUTE) return true;
  if (wall.minutes !== EARLY_CLOSE_MINUTE - 30) return true;
  if (!sessionHasFiveMinute(series, hourTime)) return true;
  const endUtc = hourCloseUtc(hourTime);
  const expected = expectedChildCount(wall.minutes, EARLY_CLOSE_MINUTE, 5 * 60_000);
  return rowsInHour(series["5m"], hourTime, endUtc).length >= expected;
}

function aggregateChildBars(rows) {
  if (!rows.length) return null;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const open = finiteNumber(first[1]);
  const close = finiteNumber(last[4]);
  if (open == null || close == null || !(close > 0)) return null;
  let high = open;
  let low = open;
  let volume = 0;
  for (const row of rows) {
    const rowHigh = finiteNumber(row[2]);
    const rowLow = finiteNumber(row[3]);
    const rowClose = finiteNumber(row[4]);
    if (rowHigh != null) high = Math.max(high, rowHigh);
    if (rowLow != null) low = Math.min(low, rowLow);
    if (rowClose != null) {
      high = Math.max(high, rowClose);
      low = Math.min(low, rowClose);
    }
    volume += Math.max(0, finiteNumber(row[5]) ?? 0);
  }
  high = Math.max(high, open, close);
  low = Math.min(low, open, close);
  return [open, high, low, close, Math.round(volume)];
}

/** Rebuild the restamped 12:30 half-day hour from a complete child grid. */
function rebuildEarlyCloseHour(series, hourTime, source) {
  if (!earlyCloseChildrenUsable(series, hourTime)) {
    const copy = source.slice();
    copy[0] = hourTime;
    return copy;
  }
  const wall = nyParts(hourTime);
  const endUtc = hourCloseUtc(hourTime);
  for (const key of ["5m", "15m", "30m"]) {
    const step = childStepMs(key);
    const expected = expectedChildCount(wall.minutes, EARLY_CLOSE_MINUTE, step);
    if (expected <= 0) continue;
    const children = rowsInHour(series[key], hourTime, endUtc);
    if (children.length < expected) continue;
    const aggregated = aggregateChildBars(children);
    if (!aggregated) continue;
    return [hourTime, aggregated[0], aggregated[1], aggregated[2], aggregated[3], aggregated[4] || source[5] || 0];
  }
  const copy = source.slice();
  copy[0] = hourTime;
  return copy;
}

function foldHourRow(target, source) {
  const high = finiteNumber(source[2]);
  const low = finiteNumber(source[3]);
  const close = finiteNumber(source[4]);
  if (high != null && high > target[2]) target[2] = high;
  if (low != null && low < target[3]) target[3] = low;
  if (close != null && close > 0) {
    target[4] = close;
    if (close > target[2]) target[2] = close;
    if (close < target[3]) target[3] = close;
  }
  target[5] = Math.max(0, finiteNumber(target[5]) ?? 0) + Math.max(0, finiteNumber(source[5]) ?? 0);
}

/**
 * Move Yahoo's 13:00 early-close hour back to 12:30. The 12:30 slot is a real
 * cash hour; leaving the bar on the close keeps a zero-volume print whose
 * close often disagrees with the last short bar and with the daily close.
 * 2026-12-24 SPY's 13:00 hour closed at 738.96 while the daily close was 740.23,
 * and that print became the 4-hour close. When the 5-minute grid reaches 12:55,
 * or that day has already rolled out of the 5-minute window, the hour is
 * rebuilt from the short bars. A half-finished 5-minute tail is left for
 * Tencent's minute tape.
 */
function restoreEarlyCloseHours(series) {
  const hours = series?.["1h"];
  if (!Array.isArray(hours) || hours.length === 0) return series;
  const next = [];
  let changed = false;
  for (const row of hours) {
    if (!Array.isArray(row)) {
      next.push(row);
      continue;
    }
    const time = finiteNumber(row[0]);
    const alias = time == null ? null : yahooEarlyCloseHourAlias(time);
    if (alias == null) {
      next.push(row);
      continue;
    }
    changed = true;
    const prev = next[next.length - 1];
    if (Array.isArray(prev) && finiteNumber(prev[0]) === alias) {
      const copy = prev.slice();
      foldHourRow(copy, row);
      next[next.length - 1] = copy;
      continue;
    }
    next.push(rebuildEarlyCloseHour(series, alias, row));
  }
  if (!changed) return series;
  return { ...series, "1h": next };
}

/** Sum of a complete child series inside [hour, hour + 1h). Null when the grid is short or empty. */
function volumeFromChildren(series, hourTime) {
  if (!earlyCloseChildrenUsable(series, hourTime)) return null;
  const wall = nyParts(hourTime);
  const closeMinute = nyseCashCloseMinute(wall.year, wall.month, wall.day);
  const endUtc = hourCloseUtc(hourTime);
  for (const key of CHILD_VOLUME_KEYS) {
    const step = childStepMs(key);
    const expected = expectedChildCount(wall.minutes, closeMinute, step);
    if (expected <= 0) return null;
    const rows = series[key];
    if (!Array.isArray(rows)) continue;
    let sum = 0;
    let count = 0;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const time = finiteNumber(row[0]);
      if (time == null || time < hourTime || time >= endUtc) continue;
      count += 1;
      sum += Math.max(0, finiteNumber(row[5]) ?? 0);
    }
    if (count < expected || !(sum > 0)) continue;
    return Math.round(sum);
  }
  return null;
}

function dailyVolumeByDate(series) {
  const dailyVolume = new Map();
  const daily = series["1d"];
  if (!Array.isArray(daily)) return dailyVolume;
  for (const row of daily) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    const volume = finiteNumber(row[5]);
    if (time == null || volume == null || !(volume > 0)) continue;
    const parts = nyParts(time);
    dailyVolume.set(dateKey(parts.year, parts.month, parts.day), volume);
  }
  return dailyVolume;
}

/**
 * Yahoo sometimes stores a finished hour at volume 0 while the 30-minute bars
 * inside it are normal. On 2026-12-11 the NVDA 09:30 hour was 0 and the two
 * 30-minute bars summed to 72.4M, which is what the other hours match.
 * The early-close hour is restamped to 12:30 first. A 5-minute day that stops
 * before 12:55 is left at 0 so a short 30-minute bar does not freeze the hour.
 * An hour that has not ended is left alone.
 * Filling happens after the daily scale. A restore that would push that day's
 * hour sum over 1.5× the daily total is skipped: on 2026-11-16 the NVDA 13:30
 * hour was 16.8M short, and adding it would have taken the day from 1.49× to
 * 1.54× and scaled every other hour.
 */
function fillZeroHourVolume(series, now) {
  const hours = series["1h"];
  if (!Array.isArray(hours) || hours.length === 0) return series;
  const dailyVolume = dailyVolumeByDate(series);
  const used = new Map();
  for (const row of hours) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null) continue;
    const parts = nyParts(time);
    const key = dateKey(parts.year, parts.month, parts.day);
    used.set(key, (used.get(key) ?? 0) + Math.max(0, finiteNumber(row[5]) ?? 0));
  }
  let next = null;
  for (let index = 0; index < hours.length; index += 1) {
    const row = hours[index];
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    const volume = finiteNumber(row[5]);
    if (time == null || volume == null || volume > 0) continue;
    if (now < hourCloseUtc(time)) continue;
    const restored = volumeFromChildren(series, time);
    if (restored == null) continue;
    const parts = nyParts(time);
    const key = dateKey(parts.year, parts.month, parts.day);
    const official = dailyVolume.get(key);
    const usedNow = used.get(key) ?? 0;
    if (official > 0 && usedNow + restored > official * SESSION_VOLUME_EXCESS) continue;
    used.set(key, usedNow + restored);
    if (!next) next = hours.slice();
    const copy = row.slice();
    copy[5] = restored;
    next[index] = copy;
  }
  if (!next) return series;
  return { ...series, "1h": next };
}

function dailyCloseByDate(series) {
  const closes = new Map();
  const daily = series["1d"];
  if (!Array.isArray(daily)) return closes;
  for (const row of daily) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    const close = finiteNumber(row[4]);
    if (time == null || close == null || !(close > 0)) continue;
    const parts = nyParts(time);
    closes.set(dateKey(parts.year, parts.month, parts.day), close);
  }
  return closes;
}

/** Short bars that actually traded inside the half-day 12:30 hour, even when 12:55 is missing. */
function partialEarlyCloseChild(series, hourTime) {
  const endUtc = hourCloseUtc(hourTime);
  for (const key of ["5m", "15m", "30m"]) {
    const children = rowsInHour(series[key], hourTime, endUtc);
    if (!children.length) continue;
    const aggregated = aggregateChildBars(children);
    if (aggregated) return aggregated;
  }
  return null;
}

function earlierHourVolume(hours, hourTime) {
  const day = nyParts(hourTime);
  const key = dateKey(day.year, day.month, day.day);
  let sum = 0;
  let saw = false;
  for (const row of hours) {
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null || time >= hourTime) continue;
    const parts = nyParts(time);
    if (dateKey(parts.year, parts.month, parts.day) !== key) continue;
    saw = true;
    sum += Math.max(0, finiteNumber(row[5]) ?? 0);
  }
  return saw ? sum : null;
}

/**
 * After a half day has closed, a 5-minute grid that stops at 12:45 still
 * leaves Yahoo's 13:00 quote on the restamped 12:30 hour: volume 0, and a
 * close that can sit a full percent off the daily print. 2026-12-24 SPY
 * closed at 738.96 on that hour while the daily close was 740.23, and about
 * half the universe kept the same hole. The official close is already on the
 * daily bar. Earlier hours plus that daily total recover the last hour's
 * volume, including the auction. An unfinished session is left alone so a
 * live 12:45 print is not frozen as the close.
 */
function settleIncompleteEarlyCloseHours(series, now) {
  const hours = series["1h"];
  if (!Array.isArray(hours) || hours.length === 0) return series;
  const dailyVolume = dailyVolumeByDate(series);
  const dailyClose = dailyCloseByDate(series);
  let next = null;
  for (let index = 0; index < hours.length; index += 1) {
    const row = hours[index];
    if (!Array.isArray(row)) continue;
    const time = finiteNumber(row[0]);
    if (time == null) continue;
    const wall = nyParts(time);
    if (nyseCashCloseMinute(wall.year, wall.month, wall.day) !== EARLY_CLOSE_MINUTE) continue;
    if (wall.minutes !== EARLY_CLOSE_MINUTE - 30) continue;
    if (now < hourCloseUtc(time)) continue;
    if (earlyCloseChildrenUsable(series, time) && (finiteNumber(row[5]) ?? 0) > 0) continue;
    const key = dateKey(wall.year, wall.month, wall.day);
    const child = partialEarlyCloseChild(series, time);
    const officialClose = dailyClose.get(key);
    const close = officialClose ?? (child ? child[3] : finiteNumber(row[4]));
    if (close == null || !(close > 0)) continue;
    let volume = Math.max(0, finiteNumber(row[5]) ?? 0);
    if (!(volume > 0)) {
      const earlier = earlierHourVolume(hours, time);
      const officialVolume = dailyVolume.get(key);
      if (earlier != null && officialVolume > earlier) {
        const remainder = Math.round(officialVolume - earlier);
        if (remainder > 0 && earlier + remainder <= officialVolume * SESSION_VOLUME_EXCESS) volume = remainder;
      }
      if (!(volume > 0) && child && child[4] > 0) volume = child[4];
    }
    const open = child ? child[0] : finiteNumber(row[1]);
    const high = Math.max(finiteNumber(row[2]) ?? close, child ? child[1] : close, close, open ?? close);
    const low = Math.min(finiteNumber(row[3]) ?? close, child ? child[2] : close, close, open ?? close);
    const copy = [time, open ?? close, high, low, close, volume];
    if (copy[1] === row[1] && copy[2] === row[2] && copy[3] === row[3] && copy[4] === row[4] && copy[5] === row[5]) continue;
    if (!next) next = hours.slice();
    next[index] = copy;
  }
  if (!next) return series;
  return { ...series, "1h": next };
}

const EARLY_CLOSE_LAST_BAR_KEYS = ["5m", "15m", "30m", "1h"];

/**
 * After a half day has closed, Yahoo often leaves a 13:00 quote with volume 0.
 * That print is dropped, and the official close stays on the daily bar only.
 * 2026-12-24 AAPL's last 5-minute bar closed at 345.74 while the daily close
 * was 345.67; SPY's 5-minute grid stopped at 12:45 and closed at 739.30 while
 * the daily close was 740.23. The last cash bar of that session is the one
 * that should carry the official close. Missing 12:50 and 12:55 bars are not
 * invented, and volume stays as published. An unfinished half day is left
 * alone so a live last print is not frozen as the close. Regular sessions
 * keep their own last continuous print.
 */
function settleClosedEarlyCloseLastBars(series, now) {
  const dailyClose = dailyCloseByDate(series);
  if (!dailyClose.size) return series;
  let changedSeries = series;
  for (const key of EARLY_CLOSE_LAST_BAR_KEYS) {
    const rows = changedSeries[key];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const lastIndexByDate = new Map();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!Array.isArray(row)) continue;
      const time = finiteNumber(row[0]);
      if (time == null) continue;
      const wall = nyParts(time);
      if (nyseCashCloseMinute(wall.year, wall.month, wall.day) !== EARLY_CLOSE_MINUTE) continue;
      lastIndexByDate.set(dateKey(wall.year, wall.month, wall.day), index);
    }
    let next = null;
    for (const [session, index] of lastIndexByDate) {
      const row = rows[index];
      const time = finiteNumber(row[0]);
      if (time == null) continue;
      const wall = nyParts(time);
      const closeUtc = nyCivilToUtc(wall.year, wall.month, wall.day, EARLY_CLOSE_MINUTE);
      if (now < closeUtc) continue;
      const official = dailyClose.get(session);
      if (official == null || !(official > 0)) continue;
      const close = finiteNumber(row[4]);
      if (close != null && close === official) continue;
      const open = finiteNumber(row[1]) ?? official;
      const high = Math.max(finiteNumber(row[2]) ?? official, official, open, close ?? official);
      const low = Math.min(finiteNumber(row[3]) ?? official, official, open, close ?? official);
      const volume = Math.max(0, finiteNumber(row[5]) ?? 0);
      if (!next) next = rows.slice();
      next[index] = [time, open, high, low, official, volume];
    }
    if (!next) continue;
    if (changedSeries === series) changedSeries = { ...series };
    changedSeries[key] = next;
  }
  return changedSeries;
}

/**
 * Drop impossible short-bar volume, scale a finished session down to the
 * daily total, then restore a finished hour whose volume Yahoo left at 0.
 * The restore runs last and refuses a day it would push over the daily cap,
 * so a second pass does not scale the bars the first pass just wrote.
 * A half-day hour whose 5-minute tail never arrived is settled from the
 * daily close after that. Once that half day has closed, the last 5-minute
 * through 1-hour bar of the session takes the same official close. Daily
 * and weekly rows stay. The same object comes back when nothing changes.
 */
export function reconcileEquityVolumes(series, now = Date.now()) {
  if (!series || typeof series !== "object") return series;
  return settleClosedEarlyCloseLastBars(
    settleIncompleteEarlyCloseHours(
      fillZeroHourVolume(scaleSeriesToDaily(trimSeriesToHours(restoreEarlyCloseHours(series), now), now), now),
      now,
    ),
    now,
  );
}
