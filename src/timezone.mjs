/** Wall-clock time in a named time zone, converted to epoch milliseconds. */

function zoneOffset(utc, zone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(utc);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - utc;
}

/**
 * @param {string} zone IANA name, including IBKR's older ones like "US/Eastern" or "Japan"
 * @throws RangeError for a zone the runtime doesn't know
 */
export function zonedToUtc(y, mo, d, h = 0, mi = 0, s = 0, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = guess - zoneOffset(guess, zone);
  return guess - zoneOffset(first, zone); // second pass settles daylight saving edges
}
