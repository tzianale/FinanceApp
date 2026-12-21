/**
 * Regular trading hours of a few exchanges, checked against their own time
 * zone so daylight saving time is handled. Public holidays are not.
 */
const MARKETS = [
  { name: "NYSE / Nasdaq", zone: "America/New_York", open: [9, 30], close: [16, 0] },
  { name: "London (LSE)", zone: "Europe/London", open: [8, 0], close: [16, 30] },
  { name: "Zurich (SIX)", zone: "Europe/Zurich", open: [9, 0], close: [17, 30] },
  { name: "Tokyo (TSE)", zone: "Asia/Tokyo", open: [9, 0], close: [15, 30] },
];

function timeIn(zone, date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { weekday: get("weekday"), minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

const pad = (n) => String(n).padStart(2, "0");
const fmt = ([h, m]) => `${pad(h)}:${pad(m)}`;

function marketState(market, date = new Date()) {
  const { weekday, minutes } = timeIn(market.zone, date);
  const open = market.open[0] * 60 + market.open[1];
  const close = market.close[0] * 60 + market.close[1];
  const weekend = weekday === "Sat" || weekday === "Sun";
  return { isOpen: !weekend && minutes >= open && minutes < close };
}

function renderMarkets() {
  const list = document.getElementById("markets");
  if (!list) return;
  list.replaceChildren(
    ...MARKETS.map((market) => {
      const { isOpen } = marketState(market);
      const li = document.createElement("li");
      li.className = "flex items-center gap-3 px-5 py-2.5";

      const lamp = document.createElement("span");
      lamp.className = `lamp ${isOpen ? "lamp-on" : "lamp-off"}`;
      lamp.setAttribute("aria-hidden", "true");

      const text = document.createElement("div");
      text.className = "min-w-0 flex-1";
      const name = document.createElement("p");
      name.className = "font-display text-[15px] font-semibold text-granite-900";
      name.textContent = market.name;
      const hours = document.createElement("p");
      hours.className = "text-xs tabular-nums text-granite-600";
      hours.textContent = `${fmt(market.open)}–${fmt(market.close)}`;
      text.append(name, hours);

      const badge = document.createElement("span");
      badge.className = isOpen
        ? "pill border border-emerald-600 text-emerald-800"
        : "pill border border-granite-300 text-granite-600";
      badge.textContent = isOpen ? "Open" : "Closed";

      li.append(lamp, text, badge);
      return li;
    })
  );
}
