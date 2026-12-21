/** Notification texts the backend asks the shell to show (moved from main.js). */
import { describeFill } from "../src/summary.mjs";

export function alertNotice({ symbol, kind, threshold, price, currency, dayChange }) {
  const money = (v) => `${v.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  const pct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
  const titles = {
    above: `${symbol} is above ${money(threshold)}`,
    below: `${symbol} is below ${money(threshold)}`,
    move: `${symbol} moved ${dayChange !== null ? pct(dayChange) : `${threshold}%`} today`,
    high52: `${symbol} hit a 52-week high`,
    low52: `${symbol} hit a 52-week low`,
  };
  return {
    title: titles[kind] ?? `${symbol} alert`,
    body: `Now ${money(price)}${dayChange !== null && kind !== "move" ? `, ${pct(dayChange)} today` : ""}.`,
  };
}

export const fillNotice = describeFill;

/** A new ticket waiting for the user; null for the DayTrader, which sends its own orders. */
export function proposalNotice(state) {
  const p = state.change?.proposal;
  if (state.change?.what !== "proposed" || !p || p.source?.name?.startsWith("DayTrader")) return null;
  return {
    title: `Order ticket to review: ${p.side === "sell" ? "Sell" : "Buy"} ${p.quantity} ${p.symbol}`,
    body: `Proposed by ${p.source.name}. Nothing is sent until you confirm.`,
  };
}

export function daytraderStoppedNotice({ reason, review }) {
  const pnl = `${review.pnlBase >= 0 ? "+" : ""}${review.pnlBase.toFixed(2)} ${review.baseCurrency ?? ""}`;
  return { title: `DayTrader stopped · ${pnl}`, body: reason };
}
