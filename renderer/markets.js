/**
 * Exchange hours for the Markets panel. With IBKR, the real sessions of a
 * stock on your watchlist are used, including holidays and early closes;
 * otherwise the regular hours below, checked in each exchange's own time zone
 * so daylight saving time is right (holidays unknown).
 */
const MARKETS = [
  { key: "US", name: "NYSE / Nasdaq", zone: "America/New_York", open: [9, 30], close: [16, 0], always: true },
  { key: "LSE", name: "London (LSE)", zone: "Europe/London", open: [8, 0], close: [16, 30], always: true },
  { key: "SIX", name: "Zurich (SIX)", zone: "Europe/Zurich", open: [9, 0], close: [17, 30], always: true },
  { key: "TSE", name: "Tokyo (TSE)", zone: "Asia/Tokyo", open: [9, 0], close: [15, 30], always: true },
  { key: "XETRA", name: "Frankfurt (Xetra)", zone: "Europe/Berlin", open: [9, 0], close: [17, 30] },
  { key: "AMS", name: "Amsterdam", zone: "Europe/Amsterdam", open: [9, 0], close: [17, 30] },
  { key: "PAR", name: "Paris", zone: "Europe/Paris", open: [9, 0], close: [17, 30] },
  { key: "MIL", name: "Milan", zone: "Europe/Rome", open: [9, 0], close: [17, 30] },
  { key: "HKEX", name: "Hong Kong", zone: "Asia/Hong_Kong", open: [9, 30], close: [16, 0] },
  { key: "ASX", name: "Sydney (ASX)", zone: "Australia/Sydney", open: [10, 0], close: [16, 0] },
  { key: "TSX", name: "Toronto (TSX)", zone: "America/Toronto", open: [9, 30], close: [16, 0] },
];

/** Which market a watchlist symbol trades on: "AAPL" -> "US", "SIX:NESN" -> "SIX". */
const marketKeyOf = (symbol) => (symbol.includes(":") ? symbol.split(":")[0] : "US");

function timeIn(zone, date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    weekday: get("weekday"),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
    day: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

const pad = (n) => String(n).padStart(2, "0");
const fmt = ([h, m]) => `${pad(h)}:${pad(m)}`;

/**
 * @param live optional { sessions: [{start, end}], closedDays: ["YYYY-MM-DD"] } from IBKR
 * @returns {{ isOpen, holiday, live, closesAt?, opensAt? }} times as epoch ms
 */
function marketState(market, date = new Date(), live = null) {
  const now = date.getTime();
  const { weekday, minutes, day } = timeIn(market.zone, date);
  const weekend = weekday === "Sat" || weekday === "Sun";
  if (live && live.sessions?.length && live.sessions.at(-1).end > now) {
    const current = live.sessions.find((s) => s.start <= now && now < s.end);
    const next = live.sessions.find((s) => s.start > now);
    return {
      isOpen: Boolean(current),
      holiday: !weekend && live.closedDays.includes(day),
      live: true,
      closesAt: current?.end ?? null,
      opensAt: next?.start ?? null,
    };
  }
  const open = market.open[0] * 60 + market.open[1];
  const close = market.close[0] * 60 + market.close[1];
  return { isOpen: !weekend && minutes >= open && minutes < close, holiday: false, live: false };
}

function clockIn(zone, time, withDay) {
  const options = { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  if (withDay) options.weekday = "short";
  return new Intl.DateTimeFormat("en-GB", options).format(time);
}

/**
 * @param liveByKey market key -> IBKR sessions, from stocks on the watchlist
 * @param watchedKeys market keys of the watchlist, so their markets are listed too
 */
function renderMarkets(liveByKey = {}, watchedKeys = []) {
  const list = document.getElementById("markets");
  if (!list) return;
  const now = new Date();
  const shown = MARKETS.filter((m) => m.always || watchedKeys.includes(m.key));
  let anyLive = false;
  list.replaceChildren(
    ...shown.map((market) => {
      const state = marketState(market, now, liveByKey[market.key]);
      anyLive ||= state.live;
      const li = document.createElement("li");
      li.className = "flex items-center gap-3 px-5 py-2.5";

      const lamp = document.createElement("span");
      lamp.className = `lamp ${state.isOpen ? "lamp-on" : "lamp-off"}`;
      lamp.setAttribute("aria-hidden", "true");

      const text = document.createElement("div");
      text.className = "min-w-0 flex-1";
      const name = document.createElement("p");
      name.className = "font-display text-[15px] font-semibold text-granite-900";
      name.textContent = market.name;
      const hours = document.createElement("p");
      hours.className = "text-xs tabular-nums text-granite-600";
      if (state.live && state.isOpen && state.closesAt) {
        hours.textContent = `Closes ${clockIn(market.zone, state.closesAt, false)}`;
      } else if (state.live && state.opensAt) {
        const sameDay = timeIn(market.zone, new Date(state.opensAt)).day === timeIn(market.zone, now).day;
        hours.textContent = `${state.holiday ? "Holiday. " : ""}Opens ${clockIn(market.zone, state.opensAt, !sameDay)}`;
      } else {
        hours.textContent = `${fmt(market.open)}–${fmt(market.close)}`;
      }
      text.append(name, hours);

      const badge = document.createElement("span");
      badge.className = state.isOpen
        ? "pill border border-emerald-600 text-emerald-800"
        : "pill border border-granite-300 text-granite-600";
      badge.textContent = state.isOpen ? "Open" : state.holiday ? "Holiday" : "Closed";

      li.append(lamp, text, badge);
      return li;
    })
  );
  const note = document.getElementById("markets-note");
  if (note) {
    note.textContent = anyLive
      ? "Local exchange time. Hours from IBKR, with holidays, for markets on your watchlist."
      : "Regular hours in local exchange time. Holidays not included.";
  }
}
