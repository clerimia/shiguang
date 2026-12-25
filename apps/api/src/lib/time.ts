const offsetMinutes = (timezone: string, at: number): number => {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    timeZoneName: "longOffset",
  });
  const name = formatter
    .formatToParts(new Date(at))
    .find((part) => part.type === "timeZoneName")?.value;
  if (!name || name === "GMT") return 0;
  const match = name.match(/GMT([+-])(\d{2}):(\d{2})/);
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
};

/** Next local wall-clock time (e.g. 03:00) in a given IANA timezone. */
export const nextDailyAt = (
  hour: number,
  minute: number,
  timezone: string,
  fromMs: number,
): number => {
  const offset = offsetMinutes(timezone, fromMs);
  const local = new Date(fromMs + offset * 60_000);
  local.setUTCHours(hour, minute, 0, 0);
  let candidate = local.getTime() - offset * 60_000;
  if (candidate <= fromMs) {
    local.setUTCDate(local.getUTCDate() + 1);
    candidate = local.getTime() - offset * 60_000;
  }
  return candidate;
};

/** Local calendar date key (`YYYY-MM-DD`) in a given IANA timezone. */
export const localDateKey = (timezone: string, atMs = Date.now()): string => {
  const offset = offsetMinutes(timezone, atMs);
  return new Date(atMs + offset * 60_000).toISOString().slice(0, 10);
};

// Resolve each midnight with its own UTC offset (a local day may last 23 or 25 hours).
export const localDayRange = (timezone: string, now: number): [number, number] => {
  const midnight = Date.parse(localDateKey(timezone, now) + "T00:00:00Z");
  const boundary = (utc: number) => {
    const candidate = utc - offsetMinutes(timezone, utc) * 60_000;
    const corrected = utc - offsetMinutes(timezone, candidate) * 60_000;
    if (candidate === corrected) return candidate;
    // A transition can also skip or repeat midnight. Find the first instant of the date.
    const date = new Date(utc).toISOString().slice(0, 10);
    let lo = utc - 86_400_000;
    let hi = utc + 86_400_000;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (localDateKey(timezone, mid) < date) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  return [boundary(midnight), boundary(midnight + 86_400_000)];
};
