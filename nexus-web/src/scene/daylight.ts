// Daylight in Sweden (Stockholm, ~59.3°N) from the real clock.
// Returns 0 (night) .. 1 (full day), with ~1 h of dusk/dawn blending.

const TZ = "Europe/Stockholm";
const LAT = 59.33 * Math.PI / 180;

export interface SwedishTime { hour: number; dayOfYear: number; utcOffset: number }

/** Local Swedish clock time (decimal hours), day of year and UTC offset (1 = CET, 2 = CEST). */
export function swedishTime(date: Date): SwedishTime {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hourCycle: "h23", timeZoneName: "shortOffset"
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "0";
  const hour = Number(get("hour")) + Number(get("minute")) / 60;
  const y = Number(get("year")), m = Number(get("month")), d = Number(get("day"));
  const dayOfYear = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 86_400_000) + 1;
  const offsetMatch = /GMT([+-]\d+)/.exec(get("timeZoneName"));
  return { hour, dayOfYear, utcOffset: offsetMatch ? Number(offsetMatch[1]) : 1 };
}

/** Approximate sunrise/sunset (local decimal hours) for Stockholm. */
export function sunTimes(dayOfYear: number, utcOffset: number): { sunrise: number; sunset: number } {
  const decl = -23.44 * Math.PI / 180 * Math.cos(2 * Math.PI / 365 * (dayOfYear + 10));
  // Sun centre at -0.833° (refraction + solar disc), standard sunrise/sunset definition.
  const h0 = -0.833 * Math.PI / 180;
  const cosH = Math.min(1, Math.max(-1, (Math.sin(h0) - Math.sin(LAT) * Math.sin(decl)) / (Math.cos(LAT) * Math.cos(decl))));
  const halfDay = Math.acos(cosH) * 12 / Math.PI;
  const solarNoon = 12 - 18.07 / 15 + utcOffset; // Stockholm longitude 18.07°E
  return { sunrise: solarNoon - halfDay, sunset: solarNoon + halfDay };
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** 0 = night, 1 = day. Blends over 45 min on each side of sunrise and sunset. */
export function daylightAt(t: SwedishTime): number {
  const { sunrise, sunset } = sunTimes(t.dayOfYear, t.utcOffset);
  return Math.min(smooth(sunrise - 0.75, sunrise + 0.75, t.hour), 1 - smooth(sunset - 0.75, sunset + 0.75, t.hour));
}
