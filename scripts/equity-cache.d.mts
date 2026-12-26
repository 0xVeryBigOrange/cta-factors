/** Cash close in minutes from midnight, or null when the NYSE cash market is shut. */
export function nyseCashCloseMinute(year: number, month: number, day: number): number | null;

/** 12:30 UTC ms when Yahoo stamped a half-day hour at the 13:00 close, otherwise null. */
export function yahooEarlyCloseHourAlias(utcMs: number): number | null;

/** Restore a zero-volume finished hour from its child bars, then scale sessions that exceed the daily total. */
export function reconcileEquityVolumes<T>(series: T, now?: number): T;

export function normalizeYahooBars(
  rows: ReadonlyArray<ReadonlyArray<number | null | undefined>> | null | undefined,
  interval?: string | null,
  regularMarketPrice?: number | null,
): number[][];
