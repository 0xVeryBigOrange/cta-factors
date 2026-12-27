import { describe, expect, it } from "vitest";
import type { Candle } from "../types";
import { appendMissingHours, appendMissingSessions, hoursFromTencentMinutes } from "./equity-extend";

function bar(time: string, open: number, high: number, low: number, close: number, volume: number): Candle {
  return { time: Date.parse(time), open, high, low, close, volume };
}

const daily = [
  bar("2026-11-30T14:30:00Z", 359.05, 359.44, 352.11, 354, 62_214_900),
  bar("2026-12-01T14:30:00Z", 350.99, 351.72, 348.45, 351.19, 38_396_200),
];

const weekly = [bar("2026-11-30T05:00:00Z", 359.05, 359.44, 348.45, 351.19, 139_042_277)];

function tencent(date: string, open: number, high: number, low: number, close: number, volume: number): Candle {
  return bar(`${date}T00:00:00Z`, open, high, low, close, volume);
}

const overlap = [
  tencent("2026-11-30", 359.05, 359.44, 352.11, 354, 62_214_900),
  tencent("2026-12-01", 350.99, 351.72, 348.45, 351.19, 38_480_745),
];

const dec2 = tencent("2026-12-02", 352.07, 352.31, 349.46, 350.95, 30_797_279);

describe("append missing equity sessions", () => {
  it("appends a closed session the Yahoo cache missed and folds it into the week", () => {
    const patched = appendMissingSessions(daily, weekly, [...overlap, dec2], Date.parse("2026-12-03T01:14:00Z"));
    expect(patched.added).toEqual(["2026-12-02"]);
    expect(patched.daily).toHaveLength(3);
    expect(patched.daily[2].time).toBe(Date.parse("2026-12-02T14:30:00Z"));
    expect(patched.daily[2].close).toBeCloseTo(350.95);
    expect(patched.weekly).toHaveLength(1);
    expect(patched.weekly[0].time).toBe(Date.parse("2026-11-30T05:00:00Z"));
    expect(patched.weekly[0].close).toBeCloseTo(350.95);
    expect(patched.weekly[0].high).toBeCloseTo(359.44);
    expect(patched.weekly[0].low).toBeCloseTo(348.45);
    expect(patched.weekly[0].volume).toBe(139_042_277 + 30_797_279);
    expect(daily[1].close).toBeCloseTo(351.19);
    expect(weekly[0].close).toBeCloseTo(351.19);
  });

  it("does not append a session that has not opened", () => {
    const patched = appendMissingSessions(daily, weekly, [...overlap, dec2], Date.parse("2026-12-02T14:00:00Z"));
    expect(patched.added).toEqual([]);
    expect(patched.daily).toHaveLength(2);
  });

  it("appends today's bar once the cash session is open", () => {
    const patched = appendMissingSessions(daily, weekly, [...overlap, dec2], Date.parse("2026-12-02T15:00:00Z"));
    expect(patched.added).toEqual(["2026-12-02"]);
    expect(patched.daily[2].time).toBe(Date.parse("2026-12-02T14:30:00Z"));
  });

  it("refuses the whole patch when the overlap close is on a different adjustment", () => {
    const drifted = tencent("2026-11-30", 359.05, 359.44, 352.11, 354 * 1.016, 62_214_900);
    const patched = appendMissingSessions(daily, weekly, [drifted, overlap[1], dec2], Date.parse("2026-12-03T01:14:00Z"));
    expect(patched.added).toEqual([]);
  });

  it("accepts a 1.4% overlap gap and still appends the later session", () => {
    const close = 354 * 1.014;
    const drifted = tencent("2026-11-30", 359.05, 370, 352.11, close, 62_214_900);
    const patched = appendMissingSessions(daily, weekly, [drifted, overlap[1], dec2], Date.parse("2026-12-03T01:14:00Z"));
    expect(patched.added).toEqual(["2026-12-02"]);
  });

  it("replaces a last bar that still has the intraday close after the session ended", () => {
    const partial = [
      daily[0],
      bar("2026-12-01T14:30:00Z", 350.99, 353.4, 350.2, 353, 20_000_000),
    ];
    const patched = appendMissingSessions(partial, weekly, overlap, Date.parse("2026-12-02T04:00:00Z"));
    expect(patched.added).toEqual(["2026-12-01"]);
    expect(patched.daily[1].time).toBe(Date.parse("2026-12-01T14:30:00Z"));
    expect(patched.daily[1].close).toBeCloseTo(351.19);
    expect(patched.daily[1].high).toBeCloseTo(351.72);
    expect(patched.weekly[0].close).toBeCloseTo(351.19);
    expect(patched.weekly[0].volume).toBe(139_042_277 + (38_480_745 - 20_000_000));
  });

  it("builds a new week from every daily bar in that week", () => {
    const history = [
      bar("2026-12-04T14:30:00Z", 350, 352, 349, 351, 10),
      bar("2026-12-07T14:30:00Z", 351, 353, 350, 352, 11),
      bar("2026-12-08T14:30:00Z", 352, 354, 351, 353, 12),
    ];
    const priorWeek = [bar("2026-11-30T05:00:00Z", 350, 352, 349, 351, 10)];
    const additions = [
      tencent("2026-12-04", 350, 352, 349, 351, 10),
      tencent("2026-12-07", 351, 353, 350, 352, 11),
      tencent("2026-12-08", 352, 354, 351, 353, 12),
      tencent("2026-12-09", 353, 356, 352, 355, 13),
    ];
    const patched = appendMissingSessions(history, priorWeek, additions, Date.parse("2026-12-10T02:00:00Z"));
    expect(patched.added).toEqual(["2026-12-09"]);
    expect(patched.weekly.map((item) => item.time)).toEqual([
      Date.parse("2026-11-30T05:00:00Z"),
      Date.parse("2026-12-07T05:00:00Z"),
    ]);
    const week = patched.weekly[1];
    expect(week.open).toBeCloseTo(351);
    expect(week.high).toBeCloseTo(356);
    expect(week.low).toBeCloseTo(350);
    expect(week.close).toBeCloseTo(355);
    expect(week.volume).toBe(11 + 12 + 13);
  });

  it("revises volume when the close print barely moved, and a second pass only adds the delta", () => {
    const partial = [
      daily[0],
      bar("2026-12-01T14:30:00Z", 350.99, 351.72, 348.45, 351.19, 12_000_000),
    ];
    const week = [bar("2026-11-30T05:00:00Z", 359.05, 359.44, 348.45, 351.19, 12_000_000 + 62_214_900)];
    const mid = appendMissingSessions(
      partial,
      week,
      [...overlap.slice(0, 1), tencent("2026-12-01", 350.99, 351.72, 348.45, 351.2, 20_000_000)],
      Date.parse("2026-12-02T04:00:00Z"),
    );
    expect(mid.added).toEqual(["2026-12-01"]);
    expect(mid.daily[1].close).toBeCloseTo(351.2);
    expect(mid.daily[1].volume).toBe(20_000_000);
    expect(mid.weekly[0].volume).toBe(62_214_900 + 20_000_000);

    const closed = appendMissingSessions(
      mid.daily,
      mid.weekly,
      overlap,
      Date.parse("2026-12-02T04:10:00Z"),
    );
    expect(closed.added).toEqual(["2026-12-01"]);
    expect(closed.daily[1].close).toBeCloseTo(351.19);
    expect(closed.daily[1].volume).toBe(38_480_745);
    expect(closed.weekly[0].volume).toBe(62_214_900 + 38_480_745);
  });

  it("keeps the anchor when the closed session is already on the cache", () => {
    const patched = appendMissingSessions(daily, weekly, overlap, Date.parse("2026-12-02T04:00:00Z"));
    expect(patched.added).toEqual([]);
    expect(patched.anchored).toBe(true);
  });

  it("does not anchor when the overlap close is on a different adjustment", () => {
    const drifted = tencent("2026-11-30", 359.05, 359.44, 352.11, 354 * 1.016, 62_214_900);
    const patched = appendMissingSessions(daily, weekly, [drifted, overlap[1]], Date.parse("2026-12-02T04:00:00Z"));
    expect(patched.anchored).toBe(false);
  });

  it("does not append a holiday that Tencent happens to print", () => {
    const christmasEve = [
      bar("2026-12-23T14:30:00Z", 100, 101, 99, 100, 10),
      bar("2026-12-24T14:30:00Z", 100, 102, 99, 101, 8),
    ];
    const additions = [
      tencent("2026-12-23", 100, 101, 99, 100, 10),
      tencent("2026-12-24", 100, 102, 99, 101, 8),
      tencent("2026-12-25", 101, 103, 100, 102, 1),
    ];
    const patched = appendMissingSessions(christmasEve, [], additions, Date.parse("2026-12-26T18:00:00Z"));
    expect(patched.added).toEqual([]);
    expect(patched.anchored).toBe(true);
  });

  it("fills a finished session Yahoo dropped between two cached days", () => {
    // Published 2026-12-23 cache jumped from Dec 21 to Dec 23 on every symbol.
    // Intraday bars for Dec 22 were present; the daily close had been left null
    // and normalizeYahooBars dropped that day. lastKey-only splicing never
    // put it back, because Dec 23 was already the tail.
    const cached = [
      bar("2026-12-21T14:30:00Z", 336.2, 342.59, 336, 342.01, 39_083_800),
      bar("2026-12-23T14:30:00Z", 342.46, 343.11, 340.38, 342.37, 11_322_198),
    ];
    const week = [bar("2026-12-21T05:00:00Z", 336.2, 343.11, 336, 342.37, 50_405_998)];
    const additions = [
      tencent("2026-12-21", 336.2, 342.59, 336, 342.01, 39_083_800),
      tencent("2026-12-22", 345.03, 345.62, 340.72, 341.54, 32_541_400),
      tencent("2026-12-23", 342.47, 343.11, 340.38, 342.43, 24_437_843),
    ];
    const patched = appendMissingSessions(cached, week, additions, Date.parse("2026-12-24T01:15:00Z"));
    expect(patched.added).toEqual(["2026-12-22", "2026-12-23"]);
    expect(patched.daily.map((item) => item.time)).toEqual([
      Date.parse("2026-12-21T14:30:00Z"),
      Date.parse("2026-12-22T14:30:00Z"),
      Date.parse("2026-12-23T14:30:00Z"),
    ]);
    expect(patched.daily[1].close).toBeCloseTo(341.54);
    expect(patched.daily[1].volume).toBe(32_541_400);
    expect(patched.daily[2].close).toBeCloseTo(342.43);
    expect(patched.daily[2].volume).toBe(24_437_843);
    expect(patched.weekly[0].close).toBeCloseTo(342.43);
    expect(patched.weekly[0].volume).toBe(50_405_998 + 32_541_400 + (24_437_843 - 11_322_198));
    expect(cached[1].close).toBeCloseTo(342.37);
  });

  it("does not rewrite an older cached session when Tencent's print drifted", () => {
    const cached = [
      bar("2026-12-21T14:30:00Z", 336.2, 342.59, 336, 342.01, 39_083_800),
      bar("2026-12-23T14:30:00Z", 342.46, 343.11, 340.38, 342.37, 11_322_198),
    ];
    const additions = [
      tencent("2026-12-21", 336.2, 342.59, 336, 342.01, 10),
      tencent("2026-12-22", 345.03, 345.62, 340.72, 341.54, 32_541_400),
      tencent("2026-12-23", 342.46, 343.11, 340.38, 342.37, 11_322_198),
    ];
    const patched = appendMissingSessions(cached, [], additions, Date.parse("2026-12-24T01:15:00Z"));
    expect(patched.added).toEqual(["2026-12-22"]);
    expect(patched.daily[0].volume).toBe(39_083_800);
    expect(patched.daily[1].time).toBe(Date.parse("2026-12-22T14:30:00Z"));
  });
});

function prints(from: number, to: number, priceAt: (minute: number) => number, volumeAt: (minute: number) => number) {
  const rows = [];
  for (let minute = from; minute <= to; minute += 1) {
    rows.push({ minute, price: priceAt(minute), volume: volumeAt(minute) });
  }
  return rows;
}

describe("tencent minute hours", () => {
  const open = 9 * 60 + 30;
  const close = 16 * 60;

  it("builds cash hours and folds the closing print into the last hour", () => {
    const rows = prints(open, close, (minute) => 100 + (minute - open) * 0.01, (minute) => (minute - open + 1) * 1000);
    rows.push({ minute: 8 * 60, price: 90, volume: 1 });
    const hours = hoursFromTencentMinutes("20261215", rows);
    expect(hours).toHaveLength(7);
    expect(hours[0].time).toBe(Date.parse("2026-12-15T14:30:00Z"));
    expect(hours[0].open).toBeCloseTo(100);
    expect(hours[0].volume).toBe(60 * 1000);
    expect(hours[6].time).toBe(Date.parse("2026-12-15T20:30:00Z"));
    expect(hours[6].close).toBeCloseTo(100 + (close - open) * 0.01);
    expect(hours[6].volume).toBe((close - open + 1) * 1000 - 6 * 60 * 1000);
  });

  it("stamps a summer session in daylight time and drops a thin hour", () => {
    const rows = prints(open, open + 59, () => 10, (minute) => (minute - open + 1) * 10);
    rows.push(...prints(open + 120, open + 129, () => 11, () => 10_000));
    const hours = hoursFromTencentMinutes("20260615", rows);
    expect(hours.map((bar) => bar.time)).toEqual([Date.parse("2026-06-15T13:30:00Z")]);
  });

  it("returns nothing for a holiday", () => {
    const rows = prints(open, close, () => 10, (minute) => minute);
    expect(hoursFromTencentMinutes("20261225", rows)).toEqual([]);
  });

  it("ends a half-day tape on the 12:30 hour and folds the 13:00 close into it", () => {
    const earlyClose = 13 * 60;
    const rows = prints(open, earlyClose, (minute) => 100 + (minute - open) * 0.01, (minute) => (minute - open + 1) * 1000);
    const hours = hoursFromTencentMinutes("20261224", rows);
    expect(hours.map((bar) => bar.time)).toEqual([
      Date.parse("2026-12-24T14:30:00Z"),
      Date.parse("2026-12-24T15:30:00Z"),
      Date.parse("2026-12-24T16:30:00Z"),
      Date.parse("2026-12-24T17:30:00Z"),
    ]);
    expect(hours[3].close).toBeCloseTo(100 + (earlyClose - open) * 0.01);
  });

  it("folds the minute after the cash close, where Tencent prints the official close", () => {
    const earlyClose = 13 * 60;
    const rows = prints(open, earlyClose, () => 740.11, (minute) => (minute - open + 1) * 1000);
    rows.push({ minute: earlyClose + 1, price: 740.23, volume: 27_997_541 });
    rows.push({ minute: earlyClose + 2, price: 740.23, volume: 27_997_541 });
    rows.push({ minute: earlyClose + 3, price: 741.00, volume: 28_000_000 });
    const hours = hoursFromTencentMinutes("20261224", rows);
    expect(hours[hours.length - 1].close).toBeCloseTo(740.23);
    expect(hours[hours.length - 1].high).toBeCloseTo(740.23);
  });

  it("keeps folding a delayed official close until Tencent volume stops rising", () => {
    const earlyClose = 13 * 60;
    const rows = prints(open, earlyClose, () => 119.98, (minute) => (minute - open + 1) * 1000);
    rows.push({ minute: earlyClose + 1, price: 119.97, volume: 8_106_895 });
    rows.push({ minute: earlyClose + 2, price: 119.97, volume: 8_108_729 });
    rows.push({ minute: earlyClose + 3, price: 120.04, volume: 9_224_696 });
    rows.push({ minute: earlyClose + 4, price: 120.04, volume: 9_224_696 });
    const hours = hoursFromTencentMinutes("20261224", rows);
    expect(hours[hours.length - 1].close).toBeCloseTo(120.04);
    expect(hours[hours.length - 1].high).toBeCloseTo(120.04);
    expect(hours[hours.length - 1].volume).toBeGreaterThan(0);
  });
});

describe("append missing equity hours", () => {
  const fetchedAt = Date.parse("2026-12-15T16:48:00Z");
  const yahoo = [
    bar("2026-12-15T14:30:00Z", 332.21, 333.37, 328.96, 329.08, 7_623_353),
    bar("2026-12-15T15:30:00Z", 329.05, 330.95, 328.49, 330.61, 12_886_750),
    bar("2026-12-15T16:30:00Z", 330.59, 331.45, 329.63, 329.78, 948_755),
  ];
  const tape = [
    bar("2026-12-15T14:30:00Z", 331.93, 333.02, 329.21, 329.21, 7_536_862),
    bar("2026-12-15T15:30:00Z", 329.08, 330.81, 328.51, 330.55, 4_456_030),
    bar("2026-12-15T16:30:00Z", 330.61, 331.34, 329.07, 329.07, 2_660_670),
    bar("2026-12-15T17:30:00Z", 329.09, 330.71, 328.64, 329.14, 2_527_085),
    bar("2026-12-15T18:30:00Z", 329.05, 330.57, 328.14, 330.05, 2_891_564),
    bar("2026-12-15T19:30:00Z", 330.02, 330.19, 329.58, 329.8, 2_697_285),
    bar("2026-12-15T20:30:00Z", 329.7, 329.9, 327.68, 327.68, 17_221_115),
  ];

  it("revises the partial tail and appends hours that have already ended", () => {
    const patched = appendMissingHours(yahoo, tape, Date.parse("2026-12-16T01:15:00Z"), fetchedAt, true);
    expect(patched.added).toEqual([
      "2026-12-15T16:30:00.000Z",
      "2026-12-15T17:30:00.000Z",
      "2026-12-15T18:30:00.000Z",
      "2026-12-15T19:30:00.000Z",
      "2026-12-15T20:30:00.000Z",
    ]);
    expect(patched.hourly[0].close).toBeCloseTo(329.08);
    expect(patched.hourly[0].high).toBeCloseTo(333.37);
    expect(patched.hourly[1].volume).toBe(12_886_750);
    expect(patched.hourly[2].close).toBeCloseTo(329.07);
    expect(patched.hourly[2].volume).toBe(2_660_670);
    expect(patched.hourly[6].close).toBeCloseTo(327.68);
    expect(yahoo[2].close).toBeCloseTo(329.78);
  });

  it("leaves the tail alone until that hour has ended", () => {
    const patched = appendMissingHours(yahoo, tape, Date.parse("2026-12-15T17:00:00Z"), fetchedAt, true);
    expect(patched.added).toEqual([]);
    expect(patched.hourly[2].close).toBeCloseTo(329.78);
  });

  it("appends the next finished hour without touching the one still printing", () => {
    const patched = appendMissingHours(yahoo, tape, Date.parse("2026-12-15T18:00:00Z"), fetchedAt, true);
    expect(patched.added).toEqual(["2026-12-15T16:30:00.000Z"]);
    expect(patched.hourly).toHaveLength(3);
  });

  it("refuses the tape when a finished overlap hour is on another adjustment", () => {
    const drifted = { ...tape[1], close: tape[1].close * 1.02 };
    const patched = appendMissingHours(yahoo, [tape[0], drifted, ...tape.slice(2)], Date.parse("2026-12-16T01:15:00Z"), fetchedAt, true);
    expect(patched.added).toEqual([]);
    expect(patched.hourly).toHaveLength(3);
  });

  it("appends a session the cache does not overlap once the daily anchor is trusted", () => {
    const previous = [bar("2026-12-14T20:30:00.000Z", 331.61, 333.63, 331.3, 332.6, 5_981_088)];
    const trusted = appendMissingHours(previous, tape, Date.parse("2026-12-16T01:15:00Z"), Date.parse("2026-12-14T22:35:00Z"), true);
    expect(trusted.hourly).toHaveLength(8);
    expect(trusted.hourly[1].time).toBe(Date.parse("2026-12-15T14:30:00Z"));
    const refused = appendMissingHours(previous, tape, Date.parse("2026-12-16T01:15:00Z"), Date.parse("2026-12-14T22:35:00Z"), false);
    expect(refused.added).toEqual([]);
    expect(refused.hourly).toHaveLength(1);
  });

  it("does not revise a tail that was already complete at fetch time", () => {
    const again = appendMissingHours(
      tape,
      tape,
      Date.parse("2026-12-16T02:00:00Z"),
      Date.parse("2026-12-16T01:20:00Z"),
      true,
    );
    expect(again.added).toEqual([]);
    expect(again.hourly[0]).toBe(tape[0]);
  });

  it("replaces Yahoo's zero-volume 13:00 half-day hour with the tape's 12:30 bar", () => {
    const yahooHalf = [
      bar("2026-12-24T16:30:00Z", 344.89, 345.16, 344.54, 344.97, 1_648_987),
      bar("2026-12-24T18:00:00Z", 344.96, 345.83, 344.46, 345.15, 0),
    ];
    const tapeHalf = [
      bar("2026-12-24T16:30:00Z", 344.89, 345.16, 344.54, 344.97, 1_640_000),
      bar("2026-12-24T17:30:00Z", 344.96, 345.83, 344.46, 345.67, 2_432_446),
    ];
    const patched = appendMissingHours(
      yahooHalf,
      tapeHalf,
      Date.parse("2026-12-26T01:00:00Z"),
      Date.parse("2026-12-25T22:52:00Z"),
      true,
    );
    expect(patched.hourly).toHaveLength(2);
    expect(patched.hourly[1].time).toBe(Date.parse("2026-12-24T17:30:00Z"));
    expect(patched.hourly[1].close).toBeCloseTo(345.67);
    expect(patched.hourly[1].volume).toBe(2_432_446);
    expect(patched.hourly[0].close).toBeCloseTo(344.97);
  });

  it("does not reject the tape when the unfinished 13:00 close is off the overlap", () => {
    const yahooHalf = [
      bar("2026-12-24T16:30:00Z", 142.37, 143.57, 141.96, 142.37, 19_828_018),
      bar("2026-12-24T18:00:00Z", 142.37, 142.38, 140.34, 140.85, 0),
    ];
    const tapeHalf = [
      bar("2026-12-24T16:30:00Z", 142.37, 143.57, 141.96, 142.37, 19_800_000),
      bar("2026-12-24T17:30:00Z", 142.37, 142.38, 140.34, 141.83, 16_286_516),
    ];
    const patched = appendMissingHours(
      yahooHalf,
      tapeHalf,
      Date.parse("2026-12-26T01:00:00Z"),
      Date.parse("2026-12-25T22:52:00Z"),
      true,
    );
    expect(patched.hourly[1].close).toBeCloseTo(141.83);
    expect(patched.hourly[1].time).toBe(Date.parse("2026-12-24T17:30:00Z"));
  });

  it("replaces a rebuilt half-day hour with the tape so the official close is kept", () => {
    const yahooHalf = [
      bar("2026-12-24T16:30:00Z", 344.89, 345.16, 344.54, 344.97, 1_648_987),
      bar("2026-12-24T17:30:00Z", 344.96, 345.83, 344.46, 345.74, 2_432_446),
    ];
    const tapeHalf = [
      bar("2026-12-24T16:30:00Z", 344.89, 345.16, 344.54, 344.97, 1_640_000),
      bar("2026-12-24T17:30:00Z", 344.96, 345.83, 344.46, 345.67, 2_470_461),
    ];
    const patched = appendMissingHours(
      yahooHalf,
      tapeHalf,
      Date.parse("2026-12-26T01:00:00Z"),
      Date.parse("2026-12-25T22:52:00Z"),
      true,
    );
    expect(patched.hourly[1].close).toBeCloseTo(345.67);
    expect(patched.hourly[1].volume).toBe(2_470_461);
    expect(patched.hourly[0].close).toBeCloseTo(344.97);
  });
});
