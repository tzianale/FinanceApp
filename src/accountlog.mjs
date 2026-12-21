/**
 * The account's value over time. IBKR's API has no history of account
 * value, so the app keeps its own: one entry per day, the last value seen.
 */

const MAX_DAYS = 5 * 366;

/** Adds or replaces today's entry. Entries: { day: "YYYY-MM-DD", value }, oldest first. */
export function recordValue(log, day, value) {
  if (!Number.isFinite(value)) return log;
  const next = log.filter((e) => e.day !== day);
  next.push({ day, value });
  next.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return next.slice(-MAX_DAYS);
}

/** Total account value in one currency, or null if the accounts' base currencies differ. */
export function totalAccountValue(accounts = []) {
  const known = accounts.filter((a) => Number.isFinite(a.netLiquidation));
  const currencies = new Set(known.map((a) => a.currency));
  if (!known.length || currencies.size !== 1) return null;
  return { currency: [...currencies][0], value: known.reduce((s, a) => s + a.netLiquidation, 0) };
}

/** Entries within the last `days` days of the newest one (all when days is null). */
export function sliceLog(log, days, today) {
  if (days === null) return log;
  const from = new Date(`${today}T12:00:00Z`).getTime() - days * 86_400_000;
  return log.filter((e) => new Date(`${e.day}T12:00:00Z`).getTime() >= from);
}

/** A made-up year for the demo: a seeded random walk on weekdays ending at today's value. */
export function demoAccountLog(value, today, days = 365) {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const end = new Date(`${today}T12:00:00Z`).getTime();
  const entries = [];
  let v = value;
  for (let i = 0; i <= days; i++) {
    const t = end - i * 86_400_000;
    const weekday = new Date(t).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    entries.push({ day: new Date(t).toISOString().slice(0, 10), value: v });
    v = v / (1 + (rand() - 0.47) * 0.024);
  }
  return entries.reverse();
}
