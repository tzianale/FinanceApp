/**
 * Trading sessions from IBKR's contract details. IBKR sends them as text in
 * the exchange's time zone, either
 *   "20261221:0930-20261221:1600;20261222:0930-20261222:1600;20261225:CLOSED"
 * or the older "20261221:0930-1600;20261225:CLOSED" (several sessions per
 * day separated by commas). Usually covers the next week.
 */
import { zonedToUtc } from "./timezone.mjs";

const DAY = /^(\d{4})(\d{2})(\d{2})$/;
const TIME = /^(\d{2})(\d{2})$/;

function at(date, time, zone) {
  const d = DAY.exec(date);
  const t = TIME.exec(time);
  if (!d || !t) return null;
  return zonedToUtc(Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]), 0, zone);
}

/**
 * @returns {{ zone, sessions: {start, end}[], closedDays: string[] } | null}
 *   closedDays as "YYYY-MM-DD" in the exchange's time zone. Null when the
 *   text or zone can't be read.
 */
export function parseTradingHours(text, zone) {
  if (!text || !zone) return null;
  const sessions = [];
  const closedDays = [];
  try {
    for (const part of String(text).split(";").map((p) => p.trim()).filter(Boolean)) {
      const [date, rest] = part.split(/:(.*)/s);
      if (!DAY.test(date) || rest === undefined) continue;
      if (rest === "CLOSED") {
        closedDays.push(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`);
        continue;
      }
      // New format: "0930-20261221:1600". Old: "0930-1600,1700-1800".
      for (const range of rest.split(",")) {
        const [from, to] = range.split("-");
        if (!from || !to) continue;
        const [endDate, endTime] = to.includes(":") ? to.split(":") : [date, to];
        const start = at(date, from, zone);
        const end = at(endDate, endTime, zone);
        if (start !== null && end !== null && end > start) sessions.push({ start, end });
      }
    }
  } catch {
    return null; // unknown time zone name
  }
  sessions.sort((a, b) => a.start - b.start);
  return { zone, sessions, closedDays };
}
