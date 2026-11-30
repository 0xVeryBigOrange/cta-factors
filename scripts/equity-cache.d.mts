/** Cash close in minutes from midnight, or null when the NYSE cash market is shut. */
export function nyseCashCloseMinute(year: number, month: number, day: number): number | null;

export function normalizeYahooBars(
  rows: ReadonlyArray<ReadonlyArray<number | null | undefined>> | null | undefined,
  interval?: string | null,
  regularMarketPrice?: number | null,
): number[][];
