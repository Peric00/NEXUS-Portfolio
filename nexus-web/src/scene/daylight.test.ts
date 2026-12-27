import { describe, expect, it } from "vitest";
import { daylightAt, sunTimes, swedishTime } from "./daylight";

describe("Swedish daylight", () => {
  it("reads Stockholm local time incl. summer time", () => {
    expect(swedishTime(new Date("2026-01-15T12:00:00Z"))).toMatchObject({ hour: 13, utcOffset: 1 });
    expect(swedishTime(new Date("2026-07-15T12:00:00Z"))).toMatchObject({ hour: 14, utcOffset: 2 });
  });

  it("has short winter days and long summer days", () => {
    const winter = sunTimes(355, 1), summer = sunTimes(172, 2);
    expect(winter.sunset - winter.sunrise).toBeLessThan(7.5);
    expect(summer.sunset - summer.sunrise).toBeGreaterThan(17.5);
  });

  it("is night at midnight and day at noon", () => {
    expect(daylightAt(swedishTime(new Date("2026-11-23T23:00:00Z")))).toBe(0);
    expect(daylightAt(swedishTime(new Date("2026-11-23T11:00:00Z")))).toBe(1);
    expect(daylightAt(swedishTime(new Date("2026-06-21T19:00:00Z")))).toBe(1); // 21:00 midsummer
  });
});
