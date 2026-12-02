/** Cash close in minutes from midnight, or null when the NYSE cash market is shut. */
export function nyseCashCloseMinute(year: number, month: number, day: number): number | null;

/** Scale finished 5m/15m/30m/1h sessions whose volume exceeds the daily total. */
export function reconcileEquityVolumes<T>(series: T, now?: number): T;

export function normalizeYahooBars(
  rows: ReadonlyArray<ReadonlyArray<number | null | undefined>> | null | undefined,
  interval?: string | null,
  regularMarketPrice?: number | null,
): number[][];
