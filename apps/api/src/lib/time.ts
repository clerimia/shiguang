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
