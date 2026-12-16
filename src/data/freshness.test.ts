import { describe, expect, it } from "vitest";
import { equityCacheFreshness, formatCacheAge, lastRegularClose, yahooCacheStatus } from "./freshness";

const MIN = 60_000;

describe("formatCacheAge", () => {
  it("rounds to minutes under an hour and to hours after that", () => {
    expect(formatCacheAge(90_000)).toBe("2 分钟");
    expect(formatCacheAge(5 * 60 * MIN)).toBe("5 小时");
    expect(formatCacheAge(90 * MIN)).toBe("1.5 小时");
  });
});

describe("last regular close", () => {
  it("uses 16:00 New York, including daylight time", () => {
    expect(new Date(lastRegularClose(Date.parse("2026-11-23T20:00:00Z"))).toISOString()).toBe("2026-11-20T21:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-11-23T22:00:00Z"))).toISOString()).toBe("2026-11-23T21:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-06-15T18:00:00Z"))).toISOString()).toBe("2026-06-12T20:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-06-15T21:00:00Z"))).toISOString()).toBe("2026-06-15T20:00:00.000Z");
  });
});

describe("equity cache freshness", () => {
  it("stays quiet for a cache taken during the session and still under four hours", () => {
    const now = Date.parse("2026-11-23T19:00:00Z");
    const status = equityCacheFreshness(now - 60 * MIN, now, now - 5 * MIN);
    expect(status.stale).toBe(false);
    expect(status.message).toBeNull();
  });

  it("warns once an open-session cache is older than four hours", () => {
    const now = Date.parse("2026-11-23T20:00:00Z");
    const status = equityCacheFreshness(Date.parse("2026-11-23T14:00:00Z"), now, Date.parse("2026-11-23T19:55:00Z"));
    expect(status.stale).toBe(true);
    expect(status.message).toContain("盘中因子可能滞后");
  });

  it("does not warn at exactly four hours", () => {
    const now = Date.parse("2026-11-23T19:00:00Z");
    const status = equityCacheFreshness(now - 4 * 60 * MIN, now, now - 5 * MIN);
    expect(status.stale).toBe(false);
  });

  it("warns after the close when the snapshot missed it", () => {
    const fetchedAt = Date.parse("2026-11-23T20:19:39Z");
    const now = Date.parse("2026-11-24T01:18:00Z");
    const status = equityCacheFreshness(fetchedAt, now, fetchedAt);
    expect(status.stale).toBe(true);
    expect(status.message).toContain("早于最近一次收盘");
  });

  it("waits through the post-close grace period", () => {
    const close = Date.parse("2026-11-23T21:00:00Z");
    const fetchedAt = Date.parse("2026-11-23T20:19:39Z");
    expect(equityCacheFreshness(fetchedAt, close + 90 * MIN - 1, fetchedAt).stale).toBe(false);
    expect(equityCacheFreshness(fetchedAt, close + 90 * MIN, fetchedAt).stale).toBe(true);
  });

  it("accepts a cache taken after the close, including over the weekend", () => {
    const afterMonday = Date.parse("2026-11-23T21:30:00Z");
    expect(equityCacheFreshness(afterMonday, Date.parse("2026-11-24T02:00:00Z"), afterMonday).stale).toBe(false);
    const afterFriday = Date.parse("2026-11-27T21:30:00Z");
    expect(equityCacheFreshness(afterFriday, Date.parse("2026-11-28T15:00:00Z"), afterFriday).stale).toBe(false);
  });

  it("warns over the weekend when Friday's close was never captured", () => {
    const status = equityCacheFreshness(Date.parse("2026-11-20T20:00:00Z"), Date.parse("2026-11-21T15:00:00Z"));
    expect(status.stale).toBe(true);
  });

  it("stays quiet on Thanksgiving when Wednesday's close was captured", () => {
    const fetchedAt = Date.parse("2026-11-25T21:30:00Z");
    const now = Date.parse("2026-11-26T20:00:00Z");
    const status = equityCacheFreshness(fetchedAt, now, Date.parse("2026-11-25T20:55:00Z"));
    expect(status.stale).toBe(false);
    expect(status.message).toBeNull();
  });

  it("still warns on a holiday when the previous close was missed", () => {
    const status = equityCacheFreshness(Date.parse("2026-11-25T18:00:00Z"), Date.parse("2026-11-26T20:00:00Z"));
    expect(status.stale).toBe(true);
    expect(status.message).toContain("早于最近一次收盘");
    expect(status.message).not.toContain("盘中");
  });

  it("uses 13:00 New York on the published early closes", () => {
    expect(new Date(lastRegularClose(Date.parse("2026-11-27T13:00:00Z"))).toISOString()).toBe("2026-11-25T21:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-11-27T18:30:00Z"))).toISOString()).toBe("2026-11-27T18:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-12-24T18:30:00Z"))).toISOString()).toBe("2026-12-24T18:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-12-25T18:00:00Z"))).toISOString()).toBe("2026-12-24T18:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2027-11-26T18:30:00Z"))).toISOString()).toBe("2027-11-26T18:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2028-07-03T17:30:00Z"))).toISOString()).toBe("2028-07-03T17:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2028-11-24T18:30:00Z"))).toISOString()).toBe("2028-11-24T18:00:00.000Z");
  });

  it("does not invent an early close the day before an observed Friday holiday", () => {
    expect(new Date(lastRegularClose(Date.parse("2026-07-02T20:30:00Z"))).toISOString()).toBe("2026-07-02T20:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2026-07-03T18:00:00Z"))).toISOString()).toBe("2026-07-02T20:00:00.000Z");
    expect(new Date(lastRegularClose(Date.parse("2027-12-24T18:00:00Z"))).toISOString()).toBe("2027-12-23T21:00:00.000Z");
  });

  it("accepts a cache taken after the 13:00 early close, including over the weekend", () => {
    const fetchedAt = Date.parse("2026-11-27T18:30:00Z");
    const duringAfternoon = equityCacheFreshness(fetchedAt, Date.parse("2026-11-27T20:00:00Z"), Date.parse("2026-11-27T17:55:00Z"));
    expect(duringAfternoon.stale).toBe(false);
    expect(duringAfternoon.message).toBeNull();
    expect(equityCacheFreshness(fetchedAt, Date.parse("2026-11-28T15:00:00Z"), fetchedAt).stale).toBe(false);
  });

  it("warns after the early close when that close was missed", () => {
    const fetchedAt = Date.parse("2026-11-27T17:00:00Z");
    const close = Date.parse("2026-11-27T18:00:00Z");
    expect(equityCacheFreshness(fetchedAt, close + 90 * MIN - 1, fetchedAt).stale).toBe(false);
    const status = equityCacheFreshness(fetchedAt, close + 90 * MIN, fetchedAt);
    expect(status.stale).toBe(true);
    expect(status.message).toContain("早于最近一次收盘");
  });

  it("warns in summer time when the snapshot is from before the close", () => {
    const status = equityCacheFreshness(Date.parse("2026-06-15T19:00:00Z"), Date.parse("2026-06-15T21:30:00Z"));
    expect(status.stale).toBe(true);
    expect(status.message).toContain("早于最近一次收盘");
  });

  it("warns after the open when intraday bars are still from the previous session", () => {
    const now = Date.parse("2026-11-23T15:15:00Z");
    const status = equityCacheFreshness(Date.parse("2026-11-23T14:40:00Z"), now, Date.parse("2026-11-20T20:55:00Z"));
    expect(status.stale).toBe(true);
    expect(status.message).toContain("上一交易日");
  });

  it("ignores a missing or invalid timestamp", () => {
    expect(equityCacheFreshness(Number.NaN).stale).toBe(false);
    expect(equityCacheFreshness(0).message).toBeNull();
  });
});

describe("yahoo cache status", () => {
  it("uses the oldest Yahoo series and ignores other sources", () => {
    const now = Date.parse("2026-11-24T01:18:00Z");
    const status = yahooCacheStatus(
      [
        { timeframe: "5m", source: "Yahoo Finance", cacheFetchedAt: Date.parse("2026-11-23T20:19:39Z"), latestBar: Date.parse("2026-11-23T20:15:00Z") },
        { timeframe: "1d", source: "Yahoo Finance", cacheFetchedAt: now - 10 * MIN, latestBar: Date.parse("2026-11-23T14:30:00Z") },
        { timeframe: "1d", source: "腾讯行情", cacheFetchedAt: now, latestBar: now },
      ],
      now,
    );
    expect(status?.stale).toBe(true);
    expect(status?.mixed).toBe(true);
    expect(status?.fetchedAt).toBe(Date.parse("2026-11-23T20:19:39Z"));
  });

  it("returns null when the symbol is not served from the Yahoo cache", () => {
    expect(yahooCacheStatus([{ timeframe: "1d", source: "腾讯行情", cacheFetchedAt: 1, latestBar: 1 }])).toBeNull();
  });

  it("keeps the intraday warning after the daily bar was filled forward", () => {
    const now = Date.parse("2026-12-03T01:14:00Z");
    const status = yahooCacheStatus(
      [
        {
          timeframe: "5m",
          source: "Yahoo Finance",
          cacheFetchedAt: Date.parse("2026-12-02T04:27:30Z"),
          latestBar: Date.parse("2026-12-01T20:55:00Z"),
        },
        {
          timeframe: "1d",
          source: "Yahoo Finance · 腾讯补齐",
          cacheFetchedAt: now - 1000,
          latestBar: Date.parse("2026-12-02T14:30:00Z"),
        },
      ],
      now,
    );
    expect(status?.stale).toBe(true);
    expect(status?.mixed).toBe(true);
    expect(status?.message).toContain("日线已补到");
    expect(status?.message).toContain("5分到4小时");
    expect(status?.fetchedAt).toBe(Date.parse("2026-12-02T04:27:30Z"));
  });

  it("says 5m to 30m are the bars still on the old cache once the hour was filled", () => {
    const now = Date.parse("2026-12-16T01:15:00Z");
    const status = yahooCacheStatus(
      [
        {
          timeframe: "5m",
          source: "Yahoo Finance",
          cacheFetchedAt: Date.parse("2026-12-15T16:48:00Z"),
          latestBar: Date.parse("2026-12-15T16:45:00Z"),
        },
        {
          timeframe: "1h",
          source: "Yahoo Finance · 腾讯补齐",
          cacheFetchedAt: now - 1000,
          latestBar: Date.parse("2026-12-15T20:30:00Z"),
        },
        {
          timeframe: "1d",
          source: "Yahoo Finance · 腾讯补齐",
          cacheFetchedAt: now - 1000,
          latestBar: Date.parse("2026-12-15T14:30:00Z"),
        },
      ],
      now,
    );
    expect(status?.stale).toBe(true);
    expect(status?.message).toContain("5分到30分");
    expect(status?.message).not.toContain("5分到4小时");
  });

  it("warns when the published cache missed the latest close, including a daily bar filled in later", () => {
    const fetchedAt = Date.parse("2026-12-03T05:00:00Z");
    const now = Date.parse("2026-12-04T01:15:00Z");
    const missed = equityCacheFreshness(fetchedAt, now);
    expect(missed.stale).toBe(true);
    expect(missed.message).toContain("早于最近一次收盘");
    const filled = equityCacheFreshness(fetchedAt, now, Date.parse("2026-12-02T20:55:00Z"), Date.parse("2026-12-03T14:30:00Z"));
    expect(filled.stale).toBe(true);
    expect(filled.message).toContain("日线已补到");
    expect(filled.message).not.toContain("因子仍按这份缓存计算");
  });

  it("says the daily bar already includes today when intraday is still yesterday", () => {
    const now = Date.parse("2026-11-23T15:15:00Z");
    const status = equityCacheFreshness(
      Date.parse("2026-11-23T14:40:00Z"),
      now,
      Date.parse("2026-11-20T20:55:00Z"),
      Date.parse("2026-11-23T14:30:00Z"),
    );
    expect(status.stale).toBe(true);
    expect(status.message).toContain("日线已含今天");
  });
});
