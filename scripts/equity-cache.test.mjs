import { describe, expect, it } from "vitest";
import { acceptPublishedEquity, mergeEquityFile, normalizeYahooBars, publishedEquityUrl, reconcileEquityVolumes, usableSeries, yahooShouldRetry } from "./equity-cache.mjs";

const previous = {
  symbol: "SPY",
  source: "yahoo",
  fetchedAt: 100,
  name: "SPDR",
  price: 500,
  changePercent: 0.2,
  series: { "5m": [[1, 1, 1, 1, 1, 1]], "1d": [[2, 2, 2, 2, 2, 2]] },
};

describe("published equity cache", () => {
  it("builds the pages url for a symbol", () => {
    expect(publishedEquityUrl("BRK.B")).toBe(
      "https://0xverybigorange.github.io/cta-factors/data/equities/BRK.B.json",
    );
  });

  it("rejects a cache that is empty or for another symbol", () => {
    expect(usableSeries({ "1d": [] })).toBe(false);
    expect(acceptPublishedEquity({ ...previous, series: { "1d": [] } }, "SPY")).toBeNull();
    expect(acceptPublishedEquity(previous, "AAPL")).toBeNull();
    expect(acceptPublishedEquity({ ...previous, source: "other" }, "SPY")).toBeNull();
    expect(acceptPublishedEquity(previous, "SPY")).toBe(previous);
  });

  it("keeps fresh bars and fills only the missing timeframes", () => {
    const merged = mergeEquityFile(
      {
        symbol: "SPY",
        source: "yahoo",
        fetchedAt: 900,
        name: "State Street",
        price: 689,
        series: { "1d": [[9, 9, 9, 9, 9, 9]] },
      },
      previous,
    );
    expect(merged.filled).toEqual(["5m"]);
    expect(merged.file.series["1d"]).toEqual([[9, 9, 9, 9, 9, 9]]);
    expect(merged.file.series["5m"]).toEqual([[1, 1, 1, 1, 1, 1]]);
    expect(merged.file.fetchedAt).toBe(900);
    expect(merged.file.seriesFetchedAt).toEqual({ "1d": 900, "5m": 100 });
    expect(merged.file.price).toBe(689);
    expect(merged.file.name).toBe("State Street");
    expect(merged.file.changePercent).toBe(0.2);
  });

  it("keeps an older per-series stamp when that timeframe is backfilled", () => {
    const merged = mergeEquityFile(
      {
        symbol: "SPY",
        source: "yahoo",
        fetchedAt: 900,
        seriesFetchedAt: { "1d": 880 },
        series: { "1d": [[9, 9, 9, 9, 9, 9]] },
      },
      { ...previous, seriesFetchedAt: { "5m": 80, "1d": 100 } },
    );
    expect(merged.filled).toEqual(["5m"]);
    expect(merged.file.seriesFetchedAt).toEqual({ "1d": 880, "5m": 80 });
    expect(merged.file.fetchedAt).toBe(900);
  });

  it("keeps the previous timestamp when this run produced no bars", () => {
    const merged = mergeEquityFile(
      { symbol: "SPY", source: "yahoo", fetchedAt: 900, series: {} },
      previous,
    );
    expect(merged.filled).toEqual(["5m", "1d"]);
    expect(merged.file.fetchedAt).toBe(100);
    expect(merged.file.seriesFetchedAt).toEqual({ "5m": 100, "1d": 100 });
    expect(merged.file.price).toBe(500);
    expect(merged.file.name).toBe("SPDR");
  });
});

describe("yahoo close prints", () => {
  const at = (iso) => Date.parse(iso);

  it("drops a trailing zero-volume print and keeps the real intraday close", () => {
    const bars = normalizeYahooBars(
      [
        [at("2026-11-25T20:55:00Z"), 716.74, 718.41, 716.15, 716.71, 3_693_325],
        [at("2026-11-25T21:00:00Z"), 716.7, 716.7, 716.7, 716.7, 0],
      ],
      "5m",
      716.7,
    );
    expect(bars).toEqual([[at("2026-11-25T20:55:00Z"), 716.74, 718.41, 716.15, 716.71, 3_693_325]]);
  });

  it("drops an in-session quote stamped at the fetch second", () => {
    const bars = normalizeYahooBars(
      [
        [at("2026-11-25T20:25:00Z"), 716.03, 716.29, 715.58, 715.92, 281_388],
        [at("2026-11-25T20:29:56Z"), 715.705, 715.705, 715.705, 715.705, 0],
      ],
      "1h",
    );
    expect(bars).toHaveLength(1);
    expect(bars[0][0]).toBe(at("2026-11-25T20:25:00Z"));
    expect(bars[0][4]).toBe(715.92);
  });

  it("keeps a zero-volume bar that still has a range, and a flat print that is not last", () => {
    const rows = [
      [at("2026-11-25T20:00:00Z"), 10, 10, 10, 10, 0],
      [at("2026-11-25T20:30:00Z"), 10, 11, 9, 10.5, 0],
    ];
    expect(normalizeYahooBars(rows, "1h")).toEqual(rows);
  });

  it("keeps a zero-volume bar while the regular session is still open", () => {
    const rows = [
      [at("2026-11-25T17:55:00Z"), 10, 11, 9, 10, 5],
      [at("2026-11-25T18:00:00Z"), 10, 11, 9, 10.2, 0],
    ];
    expect(normalizeYahooBars(rows, "5m")).toEqual(rows);
  });

  it("drops a ranged zero-volume print that opens on the 16:00 close", () => {
    const last = [at("2026-11-25T20:55:00Z"), 716.74, 718.41, 716.15, 716.71, 3_693_325];
    const bars = normalizeYahooBars(
      [last, [at("2026-11-25T21:00:00Z"), 716.7, 717.2, 716.4, 716.9, 0]],
      "5m",
    );
    expect(bars).toEqual([last]);
  });

  it("drops the 13:00 early-close print on 5m and keeps the last traded bar", () => {
    const traded = [at("2026-11-27T17:55:00Z"), 358.57, 358.76, 357.46, 358.7, 1_888_965];
    const bars = normalizeYahooBars(
      [traded, [at("2026-11-27T18:00:00Z"), 358.54, 359, 358.54, 358.98, 0]],
      "5m",
    );
    expect(bars).toEqual([traded]);
  });

  it("folds a 13:00 early-close auction into the last 5m, 15m, and 30m bars", () => {
    const five = [at("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.2, 345.74, 1_212_784];
    const fiveAuction = [at("2026-12-24T18:00:00Z"), 345.67, 345.78, 345.6, 345.6, 4_021_394];
    expect(normalizeYahooBars([five, fiveAuction], "5m")).toEqual([
      [at("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.2, 345.6, 1_212_784 + 4_021_394],
    ]);
    const quarter = [at("2026-12-24T17:45:00Z"), 344.86, 345.83, 344.82, 345.74, 1_904_901];
    const quarterAuction = [at("2026-12-24T18:00:00Z"), 345.67, 345.78, 345.22, 345.22, 4_021_394];
    expect(normalizeYahooBars([quarter, quarterAuction], "15m")).toEqual([
      [at("2026-12-24T17:45:00Z"), 344.86, 345.83, 344.82, 345.22, 1_904_901 + 4_021_394],
    ]);
    const half = [at("2026-12-24T17:30:00Z"), 344.96, 345.83, 344.46, 345.74, 2_432_504];
    const halfAuction = [at("2026-12-24T18:00:00Z"), 345.67, 345.78, 345.15, 345.15, 4_021_394];
    expect(normalizeYahooBars([half, halfAuction], "30m")).toEqual([
      [at("2026-12-24T17:30:00Z"), 344.96, 345.83, 344.46, 345.15, 2_432_504 + 4_021_394],
    ]);
  });

  it("folds a 13:00 auction into the 12:30 hour and still keeps a restamped 13:00 hour", () => {
    const lastHour = [at("2026-12-24T17:30:00Z"), 344.96, 345.83, 344.46, 345.74, 2_432_446];
    const auction = [at("2026-12-24T18:00:00Z"), 345.67, 345.99, 344.95, 345.9, 4_021_394];
    expect(normalizeYahooBars([lastHour, auction], "1h")).toEqual([
      [at("2026-12-24T17:30:00Z"), 344.96, 345.99, 344.46, 345.9, 2_432_446 + 4_021_394],
    ]);
    const prior = [at("2026-11-27T16:30:00Z"), 356.92, 358.55, 356.86, 357.99, 3_226_693];
    const restamped = [at("2026-11-27T18:00:00Z"), 358.02, 359.07, 357.46, 358.75, 1_200_000];
    expect(normalizeYahooBars([prior, restamped], "1h")).toEqual([prior, restamped]);
  });

  it("does not fold a 13:00 auction into the previous session", () => {
    const friday = [at("2026-12-23T20:55:00Z"), 342.19, 342.64, 342.05, 342.34, 2_125_164];
    const auction = [at("2026-12-24T18:00:00Z"), 345.67, 345.78, 345.6, 345.6, 4_021_394];
    expect(normalizeYahooBars([friday, auction], "5m")).toEqual([friday]);
  });

  it("folds a 13:00 auction that already sits ahead of the next session", () => {
    const traded = [at("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.2, 345.74, 1_212_784];
    const auction = [at("2026-12-24T18:00:00Z"), 345.67, 345.78, 345.6, 345.6, 4_021_394];
    const monday = [at("2026-12-28T14:30:00Z"), 346, 347, 345, 346.5, 1_000];
    expect(normalizeYahooBars([traded, auction, monday], "5m")).toEqual([
      [at("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.2, 345.6, 1_212_784 + 4_021_394],
      monday,
    ]);
  });

  it("drops a daylight-saving early-close print stamped at 13:00 New York", () => {
    const traded = [at("2028-07-03T16:55:00Z"), 100, 101, 99, 100.5, 20];
    const bars = normalizeYahooBars([traded, [at("2028-07-03T17:00:00Z"), 100.4, 101.2, 100.1, 100.8, 0]], "5m");
    expect(bars).toEqual([traded]);
  });

  it("keeps the early-close hourly bar Yahoo restamps onto 13:00", () => {
    const prior = [at("2026-11-27T16:30:00Z"), 356.92, 358.55, 356.86, 357.99, 3_226_693];
    const partial = [at("2026-11-27T18:00:00Z"), 358.02, 359.07, 357.46, 358.75, 0];
    expect(normalizeYahooBars([prior, partial], "1h")).toEqual([prior, partial]);
  });

  it("drops a close print that sits ahead of the next session", () => {
    const traded = [at("2026-11-27T17:55:00Z"), 358.57, 358.76, 357.46, 358.7, 1_888_965];
    const quote = [at("2026-11-27T18:00:00Z"), 358.54, 359, 358.54, 358.98, 0];
    const monday = [at("2026-11-30T14:35:00Z"), 359.05, 359.44, 352.13, 354, 6_000];
    expect(normalizeYahooBars([traded, quote, monday], "5m")).toEqual([traded, monday]);
    const halfHour = [at("2026-11-27T17:30:00Z"), 358.02, 359, 357.46, 358.7, 3_742_467];
    const halfQuote = [at("2026-11-27T18:00:00Z"), 358.77, 359.07, 358.3, 358.75, 0];
    expect(normalizeYahooBars([halfHour, halfQuote, monday], "30m")).toEqual([halfHour, monday]);
  });

  it("drops a 5m close print whose previous bar is 15 minutes earlier", () => {
    const traded = [at("2026-11-27T17:45:00Z"), 726.27, 726.27, 725.76, 725.92, 279_031];
    const quote = [at("2026-11-27T18:00:00Z"), 728.32, 728.32, 727.54, 728.22, 0];
    const monday = [at("2026-11-30T14:35:00Z"), 730, 731, 729, 730.5, 100];
    expect(normalizeYahooBars([traded, quote, monday], "5m")).toEqual([traded, monday]);
  });

  it("keeps the restamped early-close hour after the next session is appended", () => {
    const prior = [at("2026-11-27T16:30:00Z"), 356.92, 358.55, 356.86, 357.99, 3_226_693];
    const partial = [at("2026-11-27T18:00:00Z"), 358.02, 359.07, 357.46, 358.75, 0];
    const monday = [at("2026-11-30T14:30:00Z"), 359.05, 359.44, 352.13, 354, 6_117_918];
    expect(normalizeYahooBars([prior, partial, monday], "1h")).toEqual([prior, partial, monday]);
  });

  it("uses the ranged close print only to fill a missing previous close", () => {
    const bars = normalizeYahooBars(
      [
        [at("2026-11-27T17:55:00Z"), 358.57, 358.76, 357.46, null, 1_888_965],
        [at("2026-11-27T18:00:00Z"), 358.54, 359, 358.54, 358.98, 0],
      ],
      "5m",
    );
    expect(bars).toEqual([[at("2026-11-27T17:55:00Z"), 358.57, 358.98, 357.46, 358.98, 1_888_965]]);
  });

  it("fills a null daily close from the official price without moving a finished bar", () => {
    const tuesday = [at("2026-11-24T14:30:00Z"), 715.15, 720.93, 712.14, 718.78, 64_343_200];
    const bars = normalizeYahooBars(
      [tuesday, [at("2026-11-25T14:30:00Z"), 703.2, 718.43, 695.45, null, 72_380_475]],
      "1d",
      716.7,
    );
    expect(bars[0]).toEqual(tuesday);
    expect(bars[1]).toEqual([at("2026-11-25T14:30:00Z"), 703.2, 718.43, 695.45, 716.7, 72_380_475]);
  });

  it("extends the daily range when the official close is outside it", () => {
    const bars = normalizeYahooBars([[1, 10, 11, 9, null, 100]], "1d", 12);
    expect(bars).toEqual([[1, 10, 12, 9, 12, 100]]);
  });

  it("drops a bar that still has no close", () => {
    const prior = [at("2026-11-24T14:30:00Z"), 10, 11, 9, 10.5, 100];
    expect(normalizeYahooBars([prior, [at("2026-11-25T14:30:00Z"), 10, 11, 9, null, 80]], "1d")).toEqual([prior]);
  });

  it("folds the session Yahoo split off the weekly candle back into that week", () => {
    const older = [at("2026-11-16T05:00:00Z"), 749.66, 749.82, 686.75, 689.81, 420_764_300];
    const bars = normalizeYahooBars(
      [
        older,
        [at("2026-11-23T05:00:00Z"), 724.33, 727.98, 712.14, 718.78, 152_627_000],
        [at("2026-11-25T21:00:00Z"), 703.2, 718.43, 695.45, 716.7, 72_380_475],
      ],
      "1wk",
      716.7,
    );
    expect(bars).toHaveLength(2);
    expect(bars[0]).toEqual(older);
    expect(bars[1]).toEqual([
      at("2026-11-23T05:00:00Z"),
      724.33,
      727.98,
      695.45,
      716.7,
      152_627_000 + 72_380_475,
    ]);
  });

  it("leaves Monday-stamped weekly bars a week apart, including daylight time", () => {
    const rows = [
      [at("2026-11-16T05:00:00Z"), 749.66, 749.82, 686.75, 689.81, 420_764_300],
      [at("2026-11-23T05:00:00Z"), 724.33, 727.98, 712.14, 718.78, 152_627_000],
    ];
    const summer = [
      [at("2026-06-01T04:00:00Z"), 1, 2, 1, 1.5, 10],
      [at("2026-06-08T04:00:00Z"), 1.5, 2, 1, 1.8, 12],
    ];
    expect(normalizeYahooBars(rows, "1w", 999)).toEqual(rows);
    expect(normalizeYahooBars(summer, "1wk")).toEqual(summer);
    expect(normalizeYahooBars(normalizeYahooBars(rows, "1wk"), "1wk")).toEqual(rows);
  });
});

describe("session volume", () => {
  const at = (iso) => Date.parse(iso);
  const bar = (iso, volume) => [at(iso), 10, 11, 9, 10.5, volume];

  it("scales a closed session down to the daily volume and leaves price untouched", () => {
    const intraday = [bar("2026-12-01T14:30:00Z", 20), bar("2026-12-01T20:55:00Z", 180)];
    const daily = [bar("2026-12-01T14:30:00Z", 100)];
    const now = at("2026-12-01T21:30:00Z");
    const series = reconcileEquityVolumes({ "5m": intraday, "1d": daily, "1w": [bar("2026-11-30T05:00:00Z", 999)] }, now);
    expect(series["5m"].map((row) => row[5])).toEqual([10, 90]);
    expect(series["5m"][0].slice(0, 5)).toEqual(intraday[0].slice(0, 5));
    expect(series["5m"][1].slice(0, 5)).toEqual(intraday[1].slice(0, 5));
    expect(series["1d"]).toBe(daily);
    expect(series["1w"]).toEqual([bar("2026-11-30T05:00:00Z", 999)]);
    expect(reconcileEquityVolumes(series, now)["5m"]).toBe(series["5m"]);
  });

  it("does not scale the session that is still open, including in daylight time", () => {
    const intraday = [bar("2026-06-15T13:30:00Z", 50), bar("2026-06-15T18:00:00Z", 250)];
    const daily = [bar("2026-06-15T13:30:00Z", 100)];
    const during = reconcileEquityVolumes({ "5m": intraday, "1d": daily }, at("2026-06-15T19:00:00Z"));
    expect(during["5m"]).toBe(intraday);
    const closed = [...intraday, bar("2026-06-15T19:55:00Z", 0)];
    const after = reconcileEquityVolumes({ "15m": closed, "1d": daily }, at("2026-06-15T20:30:00Z"));
    expect(after["15m"].reduce((sum, row) => sum + row[5], 0)).toBe(100);
  });

  it("does not scale a session whose bars stop before the cash close", () => {
    const intraday = [bar("2026-12-15T14:30:00Z", 8_000_000), bar("2026-12-15T16:30:00Z", 13_000_000)];
    const daily = [bar("2026-12-15T14:30:00Z", 13_000_000)];
    const series = { "1h": intraday, "1d": daily };
    expect(reconcileEquityVolumes(series, at("2026-12-16T01:15:00Z"))).toBe(series);
  });

  it("scales an earlier closed day and leaves the open day", () => {
    const monday = [bar("2026-11-30T14:30:00Z", 80), bar("2026-11-30T20:55:00Z", 320)];
    const tuesday = [bar("2026-12-01T14:30:00Z", 40), bar("2026-12-01T16:00:00Z", 360)];
    const series = reconcileEquityVolumes(
      {
        "30m": [...monday, ...tuesday],
        "1d": [bar("2026-11-30T14:30:00Z", 100), bar("2026-12-01T14:30:00Z", 100)],
      },
      at("2026-12-01T17:00:00Z"),
    );
    expect(series["30m"].slice(0, 2).map((row) => row[5])).toEqual([20, 80]);
    expect(series["30m"].slice(2).map((row) => row[5])).toEqual([40, 360]);
  });

  it("keeps a closed session that is only modestly above the daily volume", () => {
    const intraday = [bar("2026-12-01T14:30:00Z", 40), bar("2026-12-01T20:55:00Z", 100)];
    const series = { "1h": intraday, "1d": [bar("2026-12-01T14:30:00Z", 100)] };
    expect(reconcileEquityVolumes(series, at("2026-12-01T22:00:00Z"))).toBe(series);
  });

  it("scales the early-close hour once 13:00 New York has passed", () => {
    const intraday = [bar("2026-11-27T14:30:00Z", 30), bar("2026-11-27T18:00:00Z", 270)];
    const during = reconcileEquityVolumes(
      { "1h": intraday, "1d": [bar("2026-11-27T14:30:00Z", 100)] },
      at("2026-11-27T17:30:00Z"),
    );
    expect(during["1h"].map((row) => row[0])).toEqual([at("2026-11-27T14:30:00Z"), at("2026-11-27T17:30:00Z")]);
    expect(during["1h"].map((row) => row[5])).toEqual([30, 270]);
    const after = reconcileEquityVolumes(
      { "1h": intraday, "1d": [bar("2026-11-27T14:30:00Z", 100)] },
      at("2026-11-27T18:30:00Z"),
    );
    expect(after["1h"].map((row) => row[5])).toEqual([10, 90]);
  });

  it("leaves intraday volume alone when that day has no daily bar", () => {
    const intraday = [bar("2026-12-01T14:30:00Z", 50), bar("2026-12-01T20:55:00Z", 450)];
    const series = { "5m": intraday, "1d": [bar("2026-11-30T14:30:00Z", 100)] };
    expect(reconcileEquityVolumes(series, at("2026-12-01T22:00:00Z"))).toBe(series);
  });

  it("cuts a short bar that prints more than the hour containing it", () => {
    const hour = [bar("2026-12-03T17:30:00Z", 2_000_000)];
    const five = [
      bar("2026-12-03T17:30:00Z", 200_000),
      bar("2026-12-03T18:10:00Z", 18_150_469),
      bar("2026-12-03T18:15:00Z", 190_000),
    ];
    const fifteen = [bar("2026-12-03T18:00:00Z", 18_457_143)];
    const fitted = [bar("2026-12-03T17:35:00Z", 2_400_000)];
    const daily = [bar("2026-12-03T14:30:00Z", 40_000_000)];
    const now = at("2026-12-03T18:45:00Z");
    const series = reconcileEquityVolumes({ "5m": five, "15m": fifteen, "30m": fitted, "1h": hour, "1d": daily }, now);
    expect(series["5m"].map((row) => row[5])).toEqual([200_000, 1_610_000, 190_000]);
    expect(series["5m"][1].slice(0, 5)).toEqual(five[1].slice(0, 5));
    expect(series["15m"].map((row) => row[5])).toEqual([2_000_000]);
    expect(series["30m"]).toBe(fitted);
    expect(series["1h"]).toBe(hour);
    expect(series["1d"]).toBe(daily);
    expect(reconcileEquityVolumes(series, now)["5m"]).toBe(series["5m"]);
    expect(reconcileEquityVolumes(series, now)["15m"]).toBe(series["15m"]);
  });

  it("splits the hour's leftover across two impossible bars and then applies the daily cap", () => {
    const hour = [bar("2026-12-03T17:30:00Z", 1_000)];
    const five = [
      bar("2026-12-03T17:30:00Z", 4_000),
      bar("2026-12-03T17:35:00Z", 6_000),
      bar("2026-12-03T20:55:00Z", 0),
    ];
    const daily = [bar("2026-12-03T14:30:00Z", 100)];
    const series = reconcileEquityVolumes(
      { "5m": five, "1h": hour, "1d": daily },
      at("2026-12-03T21:30:00Z"),
    );
    expect(series["5m"].map((row) => row[5])).toEqual([40, 60, 0]);
  });

  it("leaves the hour that is still printing, and a bar only modestly above its hour", () => {
    const hours = [
      bar("2026-12-01T13:30:00Z", 10_000),
      bar("2026-12-01T14:30:00Z", 10_000),
      bar("2026-12-01T15:30:00Z", 10_000),
    ];
    const five = [
      bar("2026-12-01T13:35:00Z", 12_000),
      bar("2026-12-01T14:35:00Z", 90_000),
      bar("2026-12-01T15:35:00Z", 90_000),
    ];
    const daily = [bar("2026-12-01T14:30:00Z", 100_000)];
    const series = reconcileEquityVolumes({ "5m": five, "1h": hours, "1d": daily }, at("2026-12-01T16:00:00Z"));
    expect(series["5m"].map((row) => row[5])).toEqual([12_000, 10_000, 90_000]);
    expect(series["1h"]).toBe(hours);
  });

  it("does not treat a zero-volume hour as the parent", () => {
    const hours = [bar("2026-11-27T16:30:00Z", 3_000_000), bar("2026-11-27T18:00:00Z", 0)];
    const thirty = [bar("2026-11-27T17:30:00Z", 3_700_000)];
    const daily = [bar("2026-11-27T14:30:00Z", 20_000_000)];
    const series = reconcileEquityVolumes({ "30m": thirty, "1h": hours, "1d": daily }, at("2026-11-27T19:00:00Z"));
    expect(series["1h"][1][0]).toBe(at("2026-11-27T17:30:00Z"));
    expect(series["1h"][1][5]).toBe(3_700_000);
    expect(series["30m"]).toBe(thirty);
  });

  it("fills a finished hour Yahoo left at zero from the 30-minute bars inside it", () => {
    const hours = [
      bar("2026-12-01T14:30:00Z", 5_000_000),
      bar("2026-12-01T15:30:00Z", 0),
      bar("2026-12-01T16:30:00Z", 4_000_000),
    ];
    const thirty = [
      bar("2026-12-01T14:30:00Z", 3_000_000),
      bar("2026-12-01T15:00:00Z", 2_000_000),
      bar("2026-12-01T15:30:00Z", 1_200_000),
      bar("2026-12-01T16:00:00Z", 800_000),
      bar("2026-12-01T16:30:00Z", 2_500_000),
      bar("2026-12-01T17:00:00Z", 1_500_000),
    ];
    const daily = [bar("2026-12-01T14:30:00Z", 40_000_000)];
    const now = at("2026-12-01T21:30:00Z");
    const series = reconcileEquityVolumes({ "30m": thirty, "1h": hours, "1d": daily }, now);
    expect(series["1h"].map((row) => row[5])).toEqual([5_000_000, 2_000_000, 4_000_000]);
    expect(series["1h"][1].slice(0, 5)).toEqual(hours[1].slice(0, 5));
    expect(series["1h"][0]).toBe(hours[0]);
    expect(series["30m"]).toBe(thirty);
    expect(series["1d"]).toBe(daily);
    expect(reconcileEquityVolumes(series, now)["1h"]).toBe(series["1h"]);
  });

  it("waits until the hour ends, and does not fill from a partial child grid", () => {
    const hours = [bar("2026-12-01T15:30:00Z", 0)];
    const thirty = [bar("2026-12-01T15:30:00Z", 1_200_000), bar("2026-12-01T16:00:00Z", 800_000)];
    const daily = [bar("2026-12-01T14:30:00Z", 40_000_000)];
    const open = { "30m": thirty, "1h": hours, "1d": daily };
    expect(reconcileEquityVolumes(open, at("2026-12-01T16:00:00Z"))).toBe(open);
    const partial = {
      "30m": [bar("2026-12-01T15:30:00Z", 1_200_000)],
      "15m": [bar("2026-12-01T15:30:00Z", 400_000), bar("2026-12-01T15:45:00Z", 400_000)],
      "1h": [bar("2026-12-01T15:30:00Z", 0)],
      "1d": daily,
    };
    expect(reconcileEquityVolumes(partial, at("2026-12-01T21:30:00Z"))).toBe(partial);
  });

  it("leaves a zero hour empty when filling it would push the day over the daily cap", () => {
    const hours = [
      bar("2026-12-01T14:30:00Z", 1_000),
      bar("2026-12-01T15:30:00Z", 0),
      bar("2026-12-01T16:30:00Z", 0),
    ];
    const thirty = [
      bar("2026-12-01T15:30:00Z", 200),
      bar("2026-12-01T16:00:00Z", 200),
      bar("2026-12-01T16:30:00Z", 200),
      bar("2026-12-01T17:00:00Z", 200),
    ];
    const daily = [bar("2026-12-01T14:30:00Z", 1_000)];
    const series = reconcileEquityVolumes(
      { "1h": hours, "30m": thirty, "1d": daily },
      at("2026-12-01T21:30:00Z"),
    );
    expect(series["1h"].map((row) => row[5])).toEqual([1_000, 400, 0]);
    expect(series["1h"][0]).toBe(hours[0]);
    expect(series["1h"][2]).toBe(hours[2]);
    expect(series["30m"]).toBe(thirty);
    expect(reconcileEquityVolumes(series, at("2026-12-01T21:30:00Z"))["1h"]).toBe(series["1h"]);
  });

  it("leaves the restamped early-close hour at zero when the only child is stamped on the close", () => {
    const hours = [bar("2026-11-27T18:00:00Z", 0)];
    const thirty = [bar("2026-11-27T18:00:00Z", 500_000)];
    const series = reconcileEquityVolumes(
      { "1h": hours, "30m": thirty, "1d": [bar("2026-11-27T14:30:00Z", 20_000_000)] },
      at("2026-11-27T19:00:00Z"),
    );
    expect(series["1h"]).toEqual([[at("2026-11-27T17:30:00Z"), 10, 11, 9, 10.5, 0]]);
    expect(series["30m"]).toBe(thirty);
  });

  it("uses 15-minute bars when a 30-minute slot is missing", () => {
    const hours = [bar("2026-12-01T15:30:00Z", 0), bar("2026-12-01T16:30:00Z", 900)];
    const fifteen = [
      bar("2026-12-01T15:30:00Z", 100),
      bar("2026-12-01T15:45:00Z", 200),
      bar("2026-12-01T16:00:00Z", 300),
      bar("2026-12-01T16:15:00Z", 400),
    ];
    const daily = [bar("2026-12-01T14:30:00Z", 40_000_000)];
    const series = reconcileEquityVolumes(
      { "30m": [bar("2026-12-01T15:30:00Z", 1_200_000)], "15m": fifteen, "1h": hours, "1d": daily },
      at("2026-12-01T21:30:00Z"),
    );
    expect(series["1h"].map((row) => row[5])).toEqual([1_000, 900]);
    expect(series["15m"]).toBe(fifteen);
    expect(series["1h"][1]).toBe(hours[1]);
  });

  it("fills the 15:30 hour from its single pre-close bar, including in daylight time", () => {
    const winter = reconcileEquityVolumes(
      {
        "1h": [bar("2026-12-01T20:30:00Z", 0)],
        "30m": [bar("2026-12-01T20:30:00Z", 7_000_000)],
        "1d": [bar("2026-12-01T14:30:00Z", 40_000_000)],
      },
      at("2026-12-01T22:00:00Z"),
    );
    expect(winter["1h"][0][5]).toBe(7_000_000);
    const summer = reconcileEquityVolumes(
      {
        "1h": [bar("2026-06-15T19:30:00Z", 0)],
        "30m": [bar("2026-06-15T19:30:00Z", 6_000_000)],
        "1d": [bar("2026-06-15T13:30:00Z", 40_000_000)],
      },
      at("2026-06-15T21:00:00Z"),
    );
    expect(summer["1h"][0][5]).toBe(6_000_000);
  });
});

describe("early-close hourly restamp", () => {
  const at = (iso) => Date.parse(iso);
  const ohlc = (iso, open, high, low, close, volume) => [at(iso), open, high, low, close, volume];

  it("moves Yahoo's 13:00 half-day hour back to 12:30 and rebuilds it from complete 5-minute bars", () => {
    const five = [
      ohlc("2026-12-24T17:30:00Z", 344.96, 345.03, 344.61, 344.70, 210_705),
      ohlc("2026-12-24T17:35:00Z", 344.70, 344.74, 344.46, 344.47, 141_499),
      ohlc("2026-12-24T17:40:00Z", 344.47, 344.85, 344.46, 344.85, 175_358),
      ohlc("2026-12-24T17:45:00Z", 344.86, 345.14, 344.82, 345.00, 225_168),
      ohlc("2026-12-24T17:50:00Z", 344.86, 345.45, 344.75, 345.38, 466_932),
      ohlc("2026-12-24T17:55:00Z", 345.39, 345.83, 345.20, 345.74, 1_212_784),
    ];
    const hours = [
      ohlc("2026-12-24T16:30:00Z", 344.89, 345.16, 344.54, 344.97, 1_648_987),
      ohlc("2026-12-24T18:00:00Z", 344.96, 345.83, 344.46, 345.15, 0),
    ];
    const series = reconcileEquityVolumes(
      { "5m": five, "1h": hours, "1d": [ohlc("2026-12-24T14:30:00Z", 343.58, 345.83, 342.60, 345.67, 12_929_900)] },
      at("2026-12-24T19:00:00Z"),
    );
    expect(series["1h"][1]).toEqual([
      at("2026-12-24T17:30:00Z"),
      344.96,
      345.83,
      344.46,
      345.67,
      210_705 + 141_499 + 175_358 + 225_168 + 466_932 + 1_212_784,
    ]);
    expect(series["5m"].at(-1)).toEqual([at("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.20, 345.67, 1_212_784]);
    expect(series["5m"].slice(0, -1)).toEqual(five.slice(0, -1));
  });

  it("settles a finished half-day hour from the daily close when 5-minute bars stop at 12:45", () => {
    const five = [
      ohlc("2026-12-24T17:30:00Z", 740.22, 740.29, 739.59, 739.78, 448_923),
      ohlc("2026-12-24T17:35:00Z", 739.76, 739.92, 739.38, 739.52, 402_345),
      ohlc("2026-12-24T17:40:00Z", 739.53, 739.54, 738.86, 739.11, 1_012_956),
      ohlc("2026-12-24T17:45:00Z", 739.12, 739.31, 739.05, 739.30, 130_477),
    ];
    const thirty = [ohlc("2026-12-24T17:30:00Z", 740.22, 740.29, 738.86, 739.30, 1_994_701)];
    const hours = [
      ohlc("2026-12-24T16:30:00Z", 740.26, 740.47, 738.93, 740.23, 4_401_612),
      ohlc("2026-12-24T18:00:00Z", 740.22, 740.32, 738.86, 738.96, 0),
    ];
    const series = reconcileEquityVolumes(
      { "5m": five, "30m": thirty, "1h": hours, "1d": [ohlc("2026-12-24T14:30:00Z", 736.62, 740.47, 736.27, 740.23, 27_997_500)] },
      at("2026-12-26T01:00:00Z"),
    );
    expect(series["1h"][1]).toEqual([
      at("2026-12-24T17:30:00Z"),
      740.22,
      740.32,
      738.86,
      740.23,
      27_997_500 - 4_401_612,
    ]);
    expect(series["5m"].at(-1)).toEqual([at("2026-12-24T17:45:00Z"), 739.12, 740.23, 739.05, 740.23, 130_477]);
    expect(series["30m"][0]).toEqual([at("2026-12-24T17:30:00Z"), 740.22, 740.29, 738.86, 740.23, 1_994_701]);
    expect(reconcileEquityVolumes(series, at("2026-12-26T01:00:00Z"))["1h"]).toBe(series["1h"]);
    expect(reconcileEquityVolumes(series, at("2026-12-26T01:00:00Z"))["5m"]).toBe(series["5m"]);
  });

  it("does not settle an unfinished half-day hour from a 5-minute grid that stops at 12:45", () => {
    const five = [
      ohlc("2026-12-24T17:30:00Z", 740.22, 740.29, 739.59, 739.78, 448_923),
      ohlc("2026-12-24T17:45:00Z", 739.12, 739.31, 739.05, 739.30, 130_477),
    ];
    const hours = [ohlc("2026-12-24T18:00:00Z", 740.22, 740.32, 738.86, 738.96, 0)];
    const series = reconcileEquityVolumes(
      { "5m": five, "1h": hours, "1d": [ohlc("2026-12-24T14:30:00Z", 736.62, 740.47, 736.27, 740.23, 20_000_000)] },
      at("2026-12-24T17:50:00Z"),
    );
    expect(series["1h"]).toEqual([[at("2026-12-24T17:30:00Z"), 740.22, 740.32, 738.86, 738.96, 0]]);
    expect(series["5m"].at(-1)[4]).toBe(739.30);
  });

  it("rebuilds a historical half-day hour from 30-minute bars after the 5-minute window has rolled off", () => {
    const hours = [
      ohlc("2026-11-27T16:30:00Z", 356.92, 358.55, 356.86, 357.99, 3_226_693),
      ohlc("2026-11-27T18:00:00Z", 358.02, 359.07, 357.46, 358.75, 0),
      ohlc("2026-11-30T14:30:00Z", 359.05, 359.44, 355.35, 356.14, 6_782_608),
    ];
    const thirty = [ohlc("2026-11-27T17:30:00Z", 358.02, 359.07, 357.46, 358.70, 3_742_467)];
    const series = reconcileEquityVolumes(
      { "30m": thirty, "1h": hours, "1d": [ohlc("2026-11-27T14:30:00Z", 358.40, 359.07, 355.64, 358.75, 20_000_000)] },
      at("2026-12-24T19:00:00Z"),
    );
    expect(series["1h"][1]).toEqual([at("2026-11-27T17:30:00Z"), 358.02, 359.07, 357.46, 358.75, 3_742_467]);
    expect(series["30m"][0]).toEqual([at("2026-11-27T17:30:00Z"), 358.02, 359.07, 357.46, 358.75, 3_742_467]);
    expect(series["1h"][2][0]).toBe(at("2026-11-30T14:30:00Z"));
  });

  it("does not rewrite a regular session's last continuous print to the daily close", () => {
    const five = [ohlc("2026-12-23T20:55:00Z", 342.19, 342.64, 342.05, 342.34, 2_125_164)];
    const series = reconcileEquityVolumes(
      { "5m": five, "1d": [ohlc("2026-12-23T14:30:00Z", 342.47, 343.11, 340.38, 342.43, 24_436_300)] },
      at("2026-12-24T01:00:00Z"),
    );
    expect(series["5m"]).toBe(five);
  });

  it("still settles a half-day last bar after the next session has been appended", () => {
    const five = [
      ohlc("2026-12-24T17:55:00Z", 345.39, 345.83, 345.20, 345.74, 1_212_784),
      ohlc("2026-12-28T14:30:00Z", 346.00, 347.00, 345.00, 346.50, 1_000),
    ];
    const series = reconcileEquityVolumes(
      { "5m": five, "1d": [ohlc("2026-12-24T14:30:00Z", 343.58, 345.83, 342.60, 345.67, 12_929_900)] },
      at("2026-12-28T15:00:00Z"),
    );
    expect(series["5m"][0]).toEqual([at("2026-12-24T17:55:00Z"), 345.39, 345.83, 345.20, 345.67, 1_212_784]);
    expect(series["5m"][1]).toEqual(five[1]);
  });
});

describe("yahoo retries", () => {
  it("retries rate limits, gateway errors, and network failures only while attempts remain", () => {
    for (const status of [429, 500, 502, 503, 504]) expect(yahooShouldRetry(status, "", 0)).toBe(true);
    expect(yahooShouldRetry(429, "", 2)).toBe(false);
    expect(yahooShouldRetry(404, "", 0)).toBe(false);
    expect(yahooShouldRetry(undefined, "TypeError", 1)).toBe(true);
    expect(yahooShouldRetry(undefined, "TimeoutError", 0)).toBe(false);
    expect(yahooShouldRetry(undefined, "AbortError", 0)).toBe(false);
    expect(yahooShouldRetry(undefined, "SyntaxError", 0)).toBe(false);
  });
});
